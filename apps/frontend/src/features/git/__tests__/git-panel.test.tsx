// Feature: ui-rebuild UR10 — selected Git actions use native workspace snapshots.
// Feature: zoc-agent-chat-rebuild R10 — guarded branch and conflict actions.
import { fireEvent, render, screen, waitFor, act } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { GitWorkspaceSnapshot, GitConflictSide } from "@/lib/tauri-bridge";
const bridge = vi.hoisted(() => ({
  gitWorkspaceSnapshot: vi.fn(),
  gitWorkspaceAction: vi.fn(),
  isTauri: () => false,
}));
const editor = vi.hoisted(() => ({
  documents: {} as Record<
    string,
    {
      key: string;
      workspaceRoot: string;
      path: string;
      text: string;
      baselineText: string;
      saving: boolean;
    }
  >,
  checkExternalChange: vi.fn(),
}));
vi.mock("@/lib/tauri-bridge", () => bridge);
vi.mock("@/shell/changes-store", () => ({ loadChanges: vi.fn() }));
vi.mock("@/features/editor/document-buffers/store", () => ({
  useDocumentBuffers: { getState: () => ({ documents: editor.documents }) },
  isDocumentDirty: (document: { text: string; baselineText: string }) =>
    document.text !== document.baselineText,
  checkExternalChange: editor.checkExternalChange,
}));
vi.mock("@/components/ui", () => ({
  Select: ({
    label,
    options,
    onValueChange,
    disabled,
  }: {
    label: string;
    options: { value: string; label: string; disabled?: boolean }[];
    onValueChange: (value: string) => void;
    disabled: boolean;
  }) => (
    <div aria-label={label}>
      {options.map((option) => (
        <button
          key={option.value}
          type="button"
          disabled={disabled || option.disabled}
          onClick={() => onValueChange(option.value)}
        >
          {option.label}
        </button>
      ))}
    </div>
  ),
}));
import { GitPanel } from "../GitPanel";
const snapshot: GitWorkspaceSnapshot = {
  workspace_root: "/work",
  token: "token1",
  branches: [],
  operation: null,
  conflict_files: [],
  supported_actions: ["git.stage", "git.unstage", "git.discard", "git.commit"],
  status: {
    is_repo: true,
    branch: "main",
    upstream: null,
    ahead: 0,
    behind: 0,
    staged: [{ path: "staged.ts", x: "M", y: " ", label: "Modified" }],
    unstaged: [
      { path: "a.ts", x: " ", y: "M", label: "Modified" },
      { path: "b.ts", x: " ", y: "M", label: "Modified" },
    ],
    untracked: [],
    conflicts: [],
  },
};
beforeEach(() => {
  vi.clearAllMocks();
  editor.documents = {};
  bridge.gitWorkspaceSnapshot.mockResolvedValue(snapshot);
  bridge.gitWorkspaceAction.mockResolvedValue("Action completed.");
});
const cleanSnapshot: GitWorkspaceSnapshot = {
  ...snapshot,
  branches: [
    { name: "main", current: true, head: "mainhash", checked_out: true },
    { name: "topic", current: false, head: "topichash", checked_out: false },
  ],
  supported_actions: [...snapshot.supported_actions, "git.branch-create", "git.branch-switch"],
  status: { ...snapshot.status, staged: [], unstaged: [] },
};
const side = (text: string, digest: string): GitConflictSide => ({
  present: true,
  text,
  digest,
  mode: "100644",
  unavailable_reason: null,
});
const conflicted: GitWorkspaceSnapshot = {
  ...cleanSnapshot,
  operation: "merge",
  token: "merge-token",
  supported_actions: ["git.commit", "git.resolve", "git.abort"],
  status: {
    ...cleanSnapshot.status,
    conflicts: [{ path: "a.ts", x: "U", y: "U", label: "Conflict" }],
  },
  conflict_files: [
    {
      path: "a.ts",
      base: side("base\n", "base-hash"),
      ours: side("ours\n", "ours-hash"),
      theirs: side("theirs\n", "theirs-hash"),
      working: side("<<<<<<< HEAD\nours\n=======\ntheirs\n>>>>>>> topic\n", "working-hash"),
      unavailable_reason: null,
    },
  ],
};
describe("selective Git actions", () => {
  it("stages only the chosen working files with the reviewed token", async () => {
    render(<GitPanel workspaceRoot="/work" />);
    fireEvent.click(await screen.findByRole("checkbox", { name: "Select working b.ts" }));
    fireEvent.click(screen.getByRole("button", { name: "Stage selected" }));
    await waitFor(() =>
      expect(bridge.gitWorkspaceAction).toHaveBeenCalledWith({
        workspace_root: "/work",
        expected_token: "token1",
        operation: "stage",
        paths: ["b.ts"],
      }),
    );
  });
  it("commits the staged index after explicit confirmation without staging working files", async () => {
    render(<GitPanel workspaceRoot="/work" />);
    const input = await screen.findByRole("textbox", { name: "Commit message" });
    fireEvent.change(input, { target: { value: "fix staged file" } });
    fireEvent.click(screen.getByRole("button", { name: "Commit staged files" }));
    expect(bridge.gitWorkspaceAction).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Confirm staged commit" }));
    await waitFor(() =>
      expect(bridge.gitWorkspaceAction).toHaveBeenCalledWith({
        workspace_root: "/work",
        expected_token: "token1",
        operation: "commit",
        paths: [],
        message: "fix staged file",
      }),
    );
  });
  it("keeps commit text and shows stale review errors", async () => {
    bridge.gitWorkspaceAction.mockRejectedValue(new Error("Git changed after review."));
    render(<GitPanel workspaceRoot="/work" />);
    fireEvent.change(await screen.findByRole("textbox", { name: "Commit message" }), {
      target: { value: "my message" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Commit staged files" }));
    fireEvent.click(screen.getByRole("button", { name: "Confirm staged commit" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Git changed after review.");
    expect(screen.getByRole("textbox", { name: "Commit message" })).toHaveValue("my message");
  });
  it("does not show an old root's late snapshot", async () => {
    let resolve!: (value: GitWorkspaceSnapshot) => void;
    bridge.gitWorkspaceSnapshot.mockReturnValueOnce(
      new Promise<GitWorkspaceSnapshot>((done) => {
        resolve = done;
      }),
    );
    const view = render(<GitPanel workspaceRoot="/old" />);
    bridge.gitWorkspaceSnapshot.mockResolvedValue({ ...snapshot, workspace_root: "/new" });
    view.rerender(<GitPanel workspaceRoot="/new" />);
    await screen.findByRole("checkbox", { name: "Select working a.ts" });
    await act(async () =>
      resolve({
        ...snapshot,
        workspace_root: "/old",
        status: { ...snapshot.status, branch: "old-branch" },
      }),
    );
    expect(screen.queryByText(/old-branch/)).not.toBeInTheDocument();
  });
  it("creates from the reviewed current commit and switches only after confirmation", async () => {
    bridge.gitWorkspaceSnapshot.mockResolvedValue(cleanSnapshot);
    render(<GitPanel workspaceRoot="/work" />);
    fireEvent.change(await screen.findByRole("textbox", { name: "New local branch" }), {
      target: { value: "codex/fix" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Create local branch" }));
    await waitFor(() =>
      expect(bridge.gitWorkspaceAction).toHaveBeenCalledWith({
        workspace_root: "/work",
        expected_token: "token1",
        operation: "branch-create",
        paths: [],
        branch: "codex/fix",
      }),
    );
    await waitFor(() => expect(screen.getByRole("button", { name: "topic" })).toBeEnabled());
    vi.clearAllMocks();
    fireEvent.click(screen.getByRole("button", { name: "topic" }));
    fireEvent.click(screen.getByRole("button", { name: "Review branch switch" }));
    expect(bridge.gitWorkspaceAction).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Confirm branch switch" }));
    await waitFor(() =>
      expect(bridge.gitWorkspaceAction).toHaveBeenCalledWith({
        workspace_root: "/work",
        expected_token: "token1",
        operation: "branch-switch",
        paths: [],
        branch: "topic",
      }),
    );
  });
  it("reviews exact conflict sides and sends one confirmed resolution", async () => {
    bridge.gitWorkspaceSnapshot.mockResolvedValue(conflicted);
    render(<GitPanel workspaceRoot="/work" />);
    fireEvent.click(await screen.findByText("Review conflict a.ts"));
    expect(screen.getByText("theirs")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Use theirs" }));
    expect(bridge.gitWorkspaceAction).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Confirm conflict resolution" }));
    await waitFor(() =>
      expect(bridge.gitWorkspaceAction).toHaveBeenCalledWith({
        workspace_root: "/work",
        expected_token: "merge-token",
        operation: "resolve",
        paths: ["a.ts"],
        resolution: "theirs",
      }),
    );
  });
  it("preserves an edited conflict draft after failure and a changed working-file refresh", async () => {
    bridge.gitWorkspaceSnapshot.mockResolvedValue(conflicted);
    bridge.gitWorkspaceAction.mockRejectedValue(new Error("Conflict file changed after review."));
    render(<GitPanel workspaceRoot="/work" />);
    fireEvent.click(await screen.findByText("Review conflict a.ts"));
    fireEvent.change(screen.getByRole("textbox", { name: "Edited resolution for a.ts" }), {
      target: { value: "my merged draft\n" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Use edited resolution" }));
    fireEvent.click(screen.getByRole("button", { name: "Confirm conflict resolution" }));
    expect(await screen.findByText("Conflict file changed after review.")).toBeInTheDocument();
    expect(screen.getByRole("textbox", { name: "Edited resolution for a.ts" })).toHaveValue(
      "my merged draft\n",
    );
    bridge.gitWorkspaceSnapshot.mockResolvedValue({
      ...conflicted,
      token: "new-token",
      conflict_files: [
        {
          ...conflicted.conflict_files[0],
          working: side("external content\n", "new-working-hash"),
        },
      ],
    });
    fireEvent.click(screen.getByRole("button", { name: "Refresh Git" }));
    await screen.findByText(/Your edited draft is retained/);
    expect(screen.getByRole("textbox", { name: "Edited resolution for a.ts" })).toHaveValue(
      "my merged draft\n",
    );
    fireEvent.click(screen.getByRole("button", { name: "Reload current working file" }));
    expect(screen.getByRole("textbox", { name: "Edited resolution for a.ts" })).toHaveValue(
      "external content\n",
    );
  });
  it("confirms merge abort and blocks it while any workspace editor draft is dirty", async () => {
    bridge.gitWorkspaceSnapshot.mockResolvedValue(conflicted);
    render(<GitPanel workspaceRoot="/work" />);
    await screen.findByRole("button", { name: "Review merge abort" });
    editor.documents = {
      other: {
        key: "other",
        workspaceRoot: "/work",
        path: "/work/unrelated.ts",
        text: "draft",
        baselineText: "old",
        saving: false,
      },
    };
    fireEvent.click(screen.getByRole("button", { name: "Review merge abort" }));
    expect(await screen.findByText(/affected editor drafts/)).toBeInTheDocument();
    expect(bridge.gitWorkspaceAction).not.toHaveBeenCalled();
    editor.documents = {};
    fireEvent.click(screen.getByRole("button", { name: "Review merge abort" }));
    expect(bridge.gitWorkspaceAction).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Confirm merge abort" }));
    await waitFor(() =>
      expect(bridge.gitWorkspaceAction).toHaveBeenCalledWith({
        workspace_root: "/work",
        expected_token: "merge-token",
        operation: "abort",
        paths: [],
      }),
    );
  });
});
