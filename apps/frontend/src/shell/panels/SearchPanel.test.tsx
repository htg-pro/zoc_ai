import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
const bridge = vi.hoisted(() => ({
  fsSearch: vi.fn(),
  workspaceReplacePreview: vi.fn(),
  workspaceReplaceApply: vi.fn(),
  workspaceReadDocument: vi.fn(),
  workspaceSaveDocument: vi.fn(),
}));
const open = vi.hoisted(() => vi.fn());
vi.mock("@/lib/tauri-bridge", () => bridge);
vi.mock("@/shell/open-file", () => ({ requestOpenFile: open }));
import {
  __resetDocumentBuffersForTests,
  editDocument,
  openDocument,
} from "@/features/editor/document-buffers/store";
import { SearchPanel } from "./SearchPanel";
const preview = {
  workspace_root: "/w",
  proposal_id: "proposal",
  total: 2,
  files: [
    {
      file: "/w/a.ts",
      base_hash: "hash",
      matches: [
        { id: "first", line: 1, column: 1, start: 0, end: 3, before: "old", after: "new" },
        { id: "second", line: 1, column: 5, start: 4, end: 7, before: "old", after: "new" },
      ],
    },
  ],
};
async function review() {
  fireEvent.change(screen.getByLabelText("Search file contents"), { target: { value: "old" } });
  fireEvent.change(screen.getByLabelText("Replacement text"), { target: { value: "new" } });
  fireEvent.click(screen.getByRole("button", { name: "Preview replacements" }));
  await screen.findByLabelText("Replace /w/a.ts:1:1");
}
beforeEach(() => {
  vi.clearAllMocks();
  __resetDocumentBuffersForTests();
  bridge.workspaceReplacePreview.mockResolvedValue(preview);
});
describe("mounted constrained replacement", () => {
  it("carries root, ignore policy, and include/exclude constraints into search and preview", async () => {
    render(<SearchPanel workspaceRoot="/w" />);
    fireEvent.change(screen.getByLabelText("Include paths"), {
      target: { value: "src/**/*.ts, *.md" },
    });
    fireEvent.change(screen.getByLabelText("Exclude paths"), {
      target: { value: "**/generated/**" },
    });
    fireEvent.click(screen.getByLabelText(/Respect ignore files/));
    await review();
    expect(bridge.workspaceReplacePreview).toHaveBeenCalledWith(
      expect.objectContaining({
        includes: ["src/**/*.ts", "*.md"],
        excludes: ["**/generated/**"],
        use_gitignore: false,
      }),
      "/w",
    );
  });
  it("applies only selected match identities and exposes the recovery receipt", async () => {
    bridge.workspaceReplaceApply.mockResolvedValue({
      proposal_id: "proposal",
      checkpoint_id: "checkpoint",
      applied_paths: ["/w/a.ts"],
      replacements: 1,
    });
    render(<SearchPanel workspaceRoot="/w" />);
    await review();
    expect(screen.getByRole("button", { name: "Apply 0 selected replacements" })).toBeDisabled();
    fireEvent.click(screen.getByLabelText("Replace /w/a.ts:1:5"));
    fireEvent.click(screen.getByRole("button", { name: "Apply 1 selected replacements" }));
    expect(await screen.findByRole("status")).toHaveTextContent("Recovery checkpoint: checkpoint");
    expect(bridge.workspaceReplaceApply).toHaveBeenCalledWith({
      workspace_root: "/w",
      proposal_id: "proposal",
      options: expect.objectContaining({ query: "old", replacement: "new" }),
      match_ids: ["second"],
    });
  });
  it("discards an old-workspace response instead of enabling an obsolete proposal", async () => {
    let resolve!: (value: typeof preview) => void;
    bridge.workspaceReplacePreview.mockImplementation(
      () =>
        new Promise((done) => {
          resolve = done;
        }),
    );
    const view = render(<SearchPanel workspaceRoot="/w" />);
    fireEvent.change(screen.getByLabelText("Search file contents"), { target: { value: "old" } });
    fireEvent.click(screen.getByRole("button", { name: "Preview replacements" }));
    view.rerender(<SearchPanel workspaceRoot="/other" />);
    await act(async () => {
      resolve(preview);
    });
    expect(screen.queryByLabelText("Replace /w/a.ts:1:1")).toBeNull();
    expect(bridge.workspaceReplaceApply).not.toHaveBeenCalled();
  });
  it("requires a fresh preview after changing the query or replacement", async () => {
    render(<SearchPanel workspaceRoot="/w" />);
    await review();
    fireEvent.click(screen.getByLabelText("Replace /w/a.ts:1:1"));
    fireEvent.change(screen.getByLabelText("Replacement text"), { target: { value: "different" } });
    expect(screen.queryByRole("button", { name: /Apply .* selected replacements/ })).toBeNull();
  });
  it("blocks replacement over dirty mounted buffers", async () => {
    bridge.workspaceReadDocument.mockResolvedValue({
      path: "/w/a.ts",
      content: "old",
      hash: "hash",
    });
    const key = await openDocument("/w", "/w/a.ts");
    editDocument(key, "unsaved");
    render(<SearchPanel workspaceRoot="/w" />);
    await review();
    fireEvent.click(screen.getByLabelText("Replace /w/a.ts:1:1"));
    expect(screen.getByRole("button", { name: "Apply 1 selected replacements" })).toBeDisabled();
    expect(screen.getByRole("alert")).toHaveTextContent("Save or resolve");
  });
  it("uses native UTF-16 columns even when the displayed line excerpt is clipped", async () => {
    bridge.fsSearch.mockResolvedValue({
      files: [
        {
          file: "/w/a.ts",
          matches: [
            {
              line: 3,
              column: 2201,
              end_column: 2204,
              start: 4400,
              end: 4403,
              text: "clipped excerpt",
            },
          ],
        },
      ],
      total: 1,
      truncated: false,
    });
    render(<SearchPanel workspaceRoot="/w" />);
    fireEvent.change(screen.getByLabelText("Search file contents"), { target: { value: "old" } });
    fireEvent.keyDown(screen.getByLabelText("Search file contents"), { key: "Enter" });
    fireEvent.click(await screen.findByText("clipped excerpt"));
    await waitFor(() =>
      expect(open).toHaveBeenCalledWith("/w/a.ts", {
        line: 3,
        column: 2201,
        endLine: 3,
        endColumn: 2204,
      }),
    );
  });
});
