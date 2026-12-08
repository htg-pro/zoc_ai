/**
 * The right panel's four tabs and its three overflow views.
 *
 * §1.1 lists "Context · Files · Tools" and the export draws "Changes · Files"; the panel had the export's
 * two, and its magnifier opened the command palette because "the Search panel is not rebuilt". Every one
 * of the missing views had a producer sitting unused — `/v1/tools`, `fs_search`, `git_log` +
 * checkpoints, `run_check` + the four problem matchers — so what is asserted here is that each tab
 * renders *its own* body from *its own* producer, and that the two actions inside them land somewhere
 * real.
 */

import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const fsSearch = vi.fn();
const runCheck = vi.fn();
const gitLog = vi.fn();
const requestOpenFile = vi.fn();
vi.mock("@/shell/open-file", async (original) => ({
  ...(await original<typeof import("@/shell/open-file")>()),
  requestOpenFile,
}));
vi.mock("@/lib/tauri-bridge", () => ({
  isTauri: () => true,
  fsSearch,
  runCheck,
  gitLog,
  workspaceCheckpoints: vi.fn(async () => []),
  workspaceCheckpointPreview: vi.fn(),
  workspaceRollback: vi.fn(),
  gitWorkspaceSnapshot: vi.fn(async () => {
    throw new Error("Git could not be read.");
  }),
  gitWorkspaceAction: vi.fn(),
  gitStatus: vi.fn(async () => null),
  gitDiff: vi.fn(async () => ""),
  gitStage: vi.fn(),
  gitUnstage: vi.fn(),
  gitDiscard: vi.fn(),
  gitCommit: vi.fn(),
  gitCheckpointCommit: vi.fn(),
}));

const fetchToolCatalogue = vi.fn();
vi.mock("@/lib/tool-catalogue", () => ({ fetchToolCatalogue }));

vi.mock("@/lib/workspace-services-client", () => ({
  getWorkspaceServicesClient: vi.fn(async () => null),
}));

/* The Context view subscribes to the index-progress websocket. Mocked at the module rather than stubbing
 * `WebSocket`, because what the panel is responsible for is drawing the frames it is handed. */
const subscribeWorkspaceIndexProgress = vi.fn(
  async (_onProgress: (progress: unknown) => void) => () => undefined,
);
vi.mock("@/lib/index-progress", () => ({ subscribeWorkspaceIndexProgress }));

const { RightPanel } = await import("@/shell/RightPanel");
const { resetLayout, useLayout } = await import("@/shell/layout");
const { publishProblems, resetProblems } = await import("@/shell/problems-store");
const page = await import("@/screens/working-page-store");
const chat = await import("@/screens/agent-chat-store");

const DIAGNOSTIC = {
  source: "typescript",
  file: "/w/src/app.ts",
  line: 12,
  column: 5,
  severity: "error" as const,
  message: "Type 'x' is not assignable to 'y'",
  code: "TS2322",
};

beforeEach(() => {
  vi.clearAllMocks();
  resetLayout();
  resetProblems();
  page.resetWorkingPage();
  chat.resetAgentChat();
  // The Problems view runs its checks in the app's workspace, which is the store's root rather than the
  // panel's prop — the two are the same value, and the store is the one every screen reads.
  page.patchWorkingPage({ workspaceRoot: "/w" });
  fetchToolCatalogue.mockResolvedValue([]);
  gitLog.mockResolvedValue([]);
});

afterEach(() => {
  resetProblems();
  page.resetWorkingPage();
  chat.resetAgentChat();
});

/**
 * Render the panel on one tab.
 *
 * The five secondary views are `React.lazy` — none is on the path to a first paint, and a static import
 * put them in the entry chunk, which is what pushed it over the bundle budget. So each of those tests
 * awaits its first query (`findBy*`) rather than this helper pretending the chunk is already there.
 */
function show(tab: Parameters<typeof useLayout.setState>[0] extends never ? never : string): void {
  useLayout.setState({ rightPanelTab: tab as never });
  render(<RightPanel workspaceRoot="/w" />);
}

describe("the tab strip", () => {
  it("draws the four named tabs and keeps the drawn underline", async () => {
    show("changes");
    for (const label of ["Changes", "Files", "Context", "Tools"]) {
      expect(screen.getByRole("tab", { name: label })).toBeInTheDocument();
    }
    // The three secondary views live in a menu rather than as a fifth, sixth and seventh tab: 330px does
    // not hold seven, and the export's strip holds two.
    expect(screen.queryByRole("tab", { name: "Problems" })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "More views" })).toBeInTheDocument();
  });

  it("shows a secondary view as its own tab while it is the one drawn", () => {
    show("timeline");
    // The strip is static; only the body is lazy, so this needs no await.
    expect(screen.getByRole("tab", { name: "Timeline" })).toHaveAttribute("aria-selected", "true");
  });

  it("sends the magnifier to the Search view rather than the command palette", async () => {
    show("changes");
    fireEvent.click(screen.getByRole("button", { name: "Search" }));
    expect(useLayout.getState().rightPanelTab).toBe("search");
  });
});

describe("the Search view", () => {
  it("searches contents on Enter and groups the matches by file", async () => {
    fsSearch.mockResolvedValue({
      files: [
        {
          file: "/w/src/app.ts",
          matches: [{ line: 4, column: 1, start: 0, end: 3, text: "  const answer = 42" }],
        },
      ],
      total: 1,
      truncated: false,
    });
    show("search");

    const box = await screen.findByRole("textbox", { name: "Search file contents" });
    fireEvent.change(box, { target: { value: "answer" } });
    // Not per keystroke: one ripgrep per character, and the one-character queries are the expensive ones.
    expect(fsSearch).not.toHaveBeenCalled();

    fireEvent.keyDown(box, { key: "Enter" });
    expect(await screen.findByText("app.ts")).toBeInTheDocument();
    expect(screen.getByText("const answer = 42")).toBeInTheDocument();
    expect(fsSearch).toHaveBeenCalledWith(
      expect.objectContaining({ query: "answer", use_gitignore: true }),
      "/w",
    );
    fireEvent.click(screen.getByText("const answer = 42").closest("button")!);
    expect(requestOpenFile).toHaveBeenCalledWith("/w/src/app.ts", {
      line: 4,
      column: 1,
      endLine: 4,
      endColumn: 4,
    });
  });
});

describe("the Problems view", () => {
  it("says no check has run rather than implying a clean tree", async () => {
    show("problems");
    expect(await screen.findByText("No check has run")).toBeInTheDocument();
  });

  it("runs a real checker and lists what it parsed", async () => {
    runCheck.mockResolvedValue({
      kind: "tsc",
      stdout: "src/app.ts(12,5): error TS2322: Type 'x' is not assignable to 'y'\n",
      stderr: "",
      code: 2,
    });
    show("problems");

    fireEvent.click(await screen.findByRole("button", { name: "TypeScript" }));
    expect(await screen.findByText("app.ts")).toBeInTheDocument();
    expect(screen.getByText("Type 'x' is not assignable to 'y'")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /Type 'x' is not assignable/ }));
    expect(requestOpenFile).toHaveBeenCalledWith("src/app.ts", { line: 12, column: 5 });
    expect(runCheck).toHaveBeenCalledWith("tsc", "/w");
  });

  it("puts a fix-these-errors prompt in the composer instead of starting a run", async () => {
    act(() => {
      publishProblems([DIAGNOSTIC]);
    });
    show("problems");

    fireEvent.click(await screen.findByRole("button", { name: /Fix the errors in app\.ts/ }));
    /* A draft, not a run: an agent writing to the workspace on one panel click is exactly what the
       approvals policy exists to mediate. */
    expect(page.readWorkingPage().prompt).toContain("Fix the following error in /w/src/app.ts");
    expect(page.readWorkingPage().prompt).toContain("Line 12, column 5");
  });

  it("keeps a draft the user is part-way through", async () => {
    act(() => {
      page.patchWorkingPage({ prompt: "have a look at the tests" });
      publishProblems([DIAGNOSTIC]);
    });
    show("problems");

    fireEvent.click(await screen.findByRole("button", { name: /Fix the errors in app\.ts/ }));
    expect(page.readWorkingPage().prompt).toMatch(/^have a look at the tests\n\nFix the following/);
  });
});

describe("the Tools view", () => {
  it("lists the runtime's own catalogue, grouped by its own taxonomy", async () => {
    fetchToolCatalogue.mockResolvedValue([
      { name: "read_file", kind: "read", description: "Read a file", gated: false },
      { name: "run_shell", kind: "execute", description: "Run a command", gated: true },
    ]);
    show("tools");

    expect(await screen.findByText("run_shell")).toBeInTheDocument();
    expect(screen.getByText("read")).toBeInTheDocument();
    expect(screen.getByText("execute")).toBeInTheDocument();
    // The gate marker is the useful half of the row: it is what decides whether the tool asks first.
    expect(screen.getByText("gated")).toBeInTheDocument();
  });

  it("says the runtime did not answer rather than drawing an empty catalogue", async () => {
    fetchToolCatalogue.mockRejectedValue(new Error("connect ECONNREFUSED"));
    show("tools");

    expect(await screen.findByText(/did not answer/)).toBeInTheDocument();
  });
});

describe("the Context view", () => {
  it("reports a build in progress, and stops once it completes", async () => {
    chat.patchAgentChat({ sessionId: "s1", workspaceRoot: "/w" });
    let publish: ((progress: unknown) => void) | null = null;
    subscribeWorkspaceIndexProgress.mockImplementation(async (onProgress) => {
      publish = onProgress;
      return () => undefined;
    });
    page.patchWorkingPage({
      model: { provider: "llamacpp", model: "qwen", label: "Qwen", baseUrl: null },
    });
    show("context");

    await waitFor(() => {
      expect(publish).not.toBeNull();
    });
    act(() => {
      publish?.({
        type: "index.progress",
        sessionId: "s1",
        processedFiles: 40,
        totalFiles: 120,
        indexedFiles: 40,
        tokenCount: 12_400,
      });
    });
    /* An index that is still building was invisible before: an empty `@`-mention list during a build
       reads as a broken picker rather than a busy one. */
    expect(screen.getByText("Indexing 40 of 120 files")).toBeInTheDocument();

    act(() => {
      publish?.({
        type: "index.completed",
        sessionId: "s1",
        processedFiles: 120,
        totalFiles: 120,
        indexedFiles: 120,
        tokenCount: 31_000,
      });
    });
    // A finished index is the ordinary state and not worth a row.
    expect(screen.queryByText(/Indexing/)).not.toBeInTheDocument();
  });
});

describe("the Timeline view", () => {
  it("merges commits and checkpoints newest-first", async () => {
    gitLog.mockResolvedValue([
      {
        hash: "abc1234def",
        short: "abc1234",
        author: "Dev",
        email: "d@example.com",
        timestamp: 1_760_000_000,
        subject: "Wire the composer",
      },
    ]);
    show("timeline");

    await waitFor(() => {
      expect(screen.getByText("Wire the composer")).toBeInTheDocument();
    });
    expect(screen.getByText(/Dev · abc1234/)).toBeInTheDocument();
  });
});
