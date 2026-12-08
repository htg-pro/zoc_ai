/**
 * The three shell regions that were pictures, and are now producers — 01-shell.md §1.1.
 *
 * Each of these surfaces drew a fixture from the design export: the sidebar's three sessions, the Changes
 * tab's three files and `+126 −18`, and a terminal made of a hardcoded prompt and four lines of Vitest
 * output. Every one had a real producer already on the bridge and no caller. These are the assertions that
 * say the wiring exists and that the honest cases are honest — an unreachable service must not read as an
 * empty one, and a count nobody could measure must not read as zero.
 */
import { act, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const bridge = {
  isTauri: () => false,
  gitStatus: vi.fn<() => Promise<unknown>>(),
  gitDiff: vi.fn(async () => ""),
  gitStage: vi.fn(async () => undefined),
  gitCommit: vi.fn(async () => "abc1234def"),
  /* Typed to admit `null`, because that is what `callOrNull` returns for a failed read and two of the cases
     below are about telling that apart from an answer. */
  fsReadText: vi.fn<(path?: string) => Promise<string | null>>(async () => "one\ntwo\nthree\n"),
  llamacppStatus: vi.fn(async () => null),
  agentRuntimeStatus: vi.fn(async () => null),
  runTaskCommand: vi.fn<() => Promise<{ stdout: string; stderr: string; code: number } | null>>(
    async () => ({ stdout: "ok\n", stderr: "", code: 0 }),
  ),
};

vi.mock("@/lib/tauri-bridge", () => bridge);
vi.mock("@/lib/mcp-client", () => ({ fetchMcpServers: vi.fn(async () => []) }));

const changes = await import("@/shell/changes-store");
const { RightPanel } = await import("@/shell/RightPanel");
const { Sidebar } = await import("@/shell/Sidebar");
const sessions = await import("@/shell/sessions-store");
const dock = await import("@/shell/dock-store");
const tasks = await import("@/shell/tasks-store");
const shortcuts = await import("@/keyboard/shortcuts");
const { useLayout, resetLayout } = await import("@/shell/layout");
const trust = await import("@/lib/trust");

/** One modified file and one untracked file, which is the interesting pair. */
const STATUS = {
  is_repo: true,
  branch: "fix/stream-tail",
  upstream: null,
  ahead: 0,
  behind: 0,
  staged: [{ path: "apps/agent-runtime/src/stream.ts", x: "M", y: " ", label: "modified" }],
  unstaged: [],
  untracked: [{ path: "docs/NEW.md", x: "?", y: "?", label: "untracked" }],
  conflicts: [],
};

const DIFF = "@@ -1,3 +1,5 @@\n context\n+added one\n+added two\n-removed one\n";

beforeEach(() => {
  vi.stubGlobal("localStorage", undefined);
  trust.__resetTrustForTests();
  trust.setTrustWorkspace("/home/dev/Archivezip");
  trust.setTrust("trusted");
  trust.setRunMode("allowlist");
  trust.addToAllowlist("commandAllowlist", "pnpm vitest");
  vi.clearAllMocks();
  bridge.gitDiff.mockResolvedValue(DIFF);
  bridge.fsReadText.mockResolvedValue("one\ntwo\nthree\n");
  act(() => {
    changes.resetChanges();
    sessions.resetSessions();
    tasks.resetTasks();
    dock.resetDock();
    resetLayout();
  });
});

afterEach(() => {
  act(() => {
    changes.resetChanges();
    sessions.resetSessions();
    dock.resetDock();
  });
  vi.unstubAllGlobals();
  trust.__resetTrustForTests();
});

describe("the Changes tab reads Git (§1.1)", () => {
  beforeEach(() => {
    useLayout.setState({ rightPanelTab: "changes" });
  });

  it("counts a tracked file from its diff and a new file from its lines", async () => {
    bridge.gitStatus.mockResolvedValue(STATUS);
    await act(async () => {
      await changes.loadChanges();
    });
    render(<RightPanel />);

    /* +2 −1 from the diff above, and the untracked file's three lines as additions. Read off each row's
       accessible name rather than by text: `−1` is also the header's total when only one file has deletions,
       and a bare `getByText` cannot say which one it found. */
    const tracked = await screen.findByRole("button", { name: /stream\.ts/ });
    expect(tracked).toHaveAccessibleName(expect.stringContaining("+2"));
    expect(tracked).toHaveAccessibleName(expect.stringContaining("−1"));
    const untracked = screen.getByRole("button", { name: /NEW\.md/ });
    expect(untracked).toHaveAccessibleName(expect.stringContaining("+3"));
    // The header total is the sum of the rows, and it names the branch.
    expect(screen.getByText(/2 files changed · fix\/stream-tail/)).toBeInTheDocument();
    expect(screen.getByText("+5")).toBeInTheDocument();
  });

  it("says a count is unknown rather than zero when the file cannot be read", async () => {
    bridge.gitStatus.mockResolvedValue(STATUS);
    bridge.fsReadText.mockResolvedValue(null);
    await act(async () => {
      await changes.loadChanges();
    });
    render(<RightPanel />);

    await screen.findByText("NEW.md");
    // The em-dash, and the header marks itself a floor rather than a total.
    expect(screen.getAllByText("—").length).toBeGreaterThan(0);
    expect(screen.getByText("+≥2")).toBeInTheDocument();
  });

  it("tells an unreachable Git apart from a clean tree", async () => {
    bridge.gitStatus.mockResolvedValue(null);
    await act(async () => {
      await changes.loadChanges();
    });
    render(<RightPanel />);

    expect(await screen.findByText("Git could not be read")).toBeInTheDocument();
    // The distinction that matters: no commit box on a tree nobody could read.
    expect(screen.queryByRole("button", { name: /^Commit/ })).toBeNull();
  });

  it("says so when the workspace is not a repository", async () => {
    bridge.gitStatus.mockResolvedValue({ ...STATUS, is_repo: false });
    await act(async () => {
      await changes.loadChanges();
    });
    render(<RightPanel />);
    expect(await screen.findByText("Not a Git repository")).toBeInTheDocument();
  });

  it("stages the unstaged rows and then commits, which is what the button says", async () => {
    bridge.gitStatus.mockResolvedValue(STATUS);
    await act(async () => {
      await changes.loadChanges();
    });

    await act(async () => {
      await changes.commitChanges("fix(stream): drain the tail chunk");
    });

    // The untracked file was not staged, and the label promised both — so it is staged first.
    expect(bridge.gitStage).toHaveBeenCalledWith(["docs/NEW.md"]);
    expect(bridge.gitCommit).toHaveBeenCalledWith("fix(stream): drain the tail chunk");
    /* And the tree is re-read afterwards rather than assumed clean: a pre-commit hook can rewrite files, so
       the panel has to ask again. That second read is why `result` is not asserted here — it publishes a
       fresh state, which is the correct behaviour and would make an assertion on the banner a race. */
    expect(bridge.gitStatus).toHaveBeenCalledTimes(2);
  });

  it("refuses to commit over conflict markers", async () => {
    bridge.gitStatus.mockResolvedValue({
      ...STATUS,
      conflicts: [{ path: "src/both.ts", x: "U", y: "U", label: "both modified" }],
    });
    await act(async () => {
      await changes.loadChanges();
    });
    await act(async () => {
      await changes.commitChanges("whatever");
    });

    expect(bridge.gitCommit).not.toHaveBeenCalled();
    const state = changes.readChanges();
    expect(state.kind === "ready" && state.result?.message).toMatch(/conflicts/i);
  });
});

describe("the sidebar reads the run diary (§1.1)", () => {
  it("tells 'not read yet' apart from 'no runs'", async () => {
    // `loadSessions` with no Workspace_Services leaves `sessions` null, which is not an empty diary.
    await act(async () => {
      await sessions.loadSessions("/home/dev/Archivezip");
    });
    render(<Sidebar />);
    expect(screen.getByText(/has not answered yet/)).toBeInTheDocument();
  });

  it("draws the rows a caller supplies, with the state as a word for a screen reader", () => {
    render(
      <Sidebar
        sessions={[
          {
            id: "run-1",
            title: "Drain the tail chunk",
            state: "attention",
            meta: "Archivezip · 4 d ago",
          },
        ]}
      />,
    );
    // The screen-reader word, then the title: "attention ·Drain the tail chunk…".
    const row = screen.getByRole("button", { name: /attention ·/ });
    expect(row).toHaveAccessibleName(expect.stringContaining("Drain the tail chunk"));
  });

  it("hands a click the run id, which is what opens the transcript", () => {
    const onSelect = vi.fn();
    render(
      <Sidebar
        onSelect={onSelect}
        sessions={[{ id: "run-7", title: "A run", state: "idle", meta: "x · 1 d ago" }]}
      />,
    );
    /* The row and its actions menu both carry the title now, so the row is addressed by its own full
       accessible name (state, title, meta) rather than by a substring that matches both. */
    const [row] = screen.getAllByRole("button", { name: /A run/ });
    (row as HTMLElement).click();
    expect(onSelect).toHaveBeenCalledWith("run-7");
  });
});

describe("the terminal dock owns real panes (§1.1)", () => {
  it("opens panes with distinct ids and keeps one active", () => {
    const first = dock.openPane();
    const second = dock.openPane();
    expect(first).not.toBe(second);
    expect(dock.readDock().activePaneId).toBe(second);
    expect(dock.readDock().panes).toHaveLength(2);
  });

  it("reuses the active pane rather than spawning a second shell", () => {
    const first = dock.ensurePane();
    expect(dock.ensurePane()).toBe(first);
    expect(dock.readDock().panes).toHaveLength(1);
  });

  it("drops a closed pane from the strip and moves the selection", async () => {
    const first = dock.openPane();
    const second = dock.openPane();
    await act(async () => {
      await dock.closePane(second);
    });
    expect(dock.readDock().panes.map((pane) => pane.id)).toEqual([first]);
    expect(dock.readDock().activePaneId).toBe(first);
  });

  it("splits into two panes, starting the second one it needs", () => {
    /* The button was disabled with a title saying a side-by-side pane needs a second mount point. It
       does — and `TerminalPane` mounts by id, so a second host is one. Splitting with a single pane and
       drawing half an empty body would be the control doing nothing useful, so the split spawns it. */
    dock.ensurePane();
    dock.toggleSplit();

    const state = dock.readDock();
    expect(state.split).toBe(true);
    expect(state.panes).toHaveLength(2);
    expect(dock.secondaryPaneId(state)).not.toBe(state.activePaneId);
  });

  it("keeps both shells running when the split closes", () => {
    dock.ensurePane();
    dock.toggleSplit();
    dock.toggleSplit();

    const state = dock.readDock();
    expect(state.split).toBe(false);
    // Unsplitting is a layout change, not a kill: the pane strip still switches between them.
    expect(state.panes).toHaveLength(2);
    expect(dock.secondaryPaneId(state)).toBeNull();
  });

  it("discovers this workspace's tasks from the files that declare them", async () => {
    /* `lib/tasks.ts` had five parsers and `lib/run-targets.ts` ordered them; nothing read either, so a
       workspace with a `pnpm test` script had no way to run it — the dock's `run_task` existed and was
       never told what to run. */
    bridge.fsReadText.mockImplementation(async (path = "") =>
      path.endsWith("package.json")
        ? JSON.stringify({ scripts: { build: "tsc -b", test: "vitest run" } })
        : null,
    );
    await act(async () => {
      await tasks.discoverTasks("/home/dev/Archivezip");
    });

    const labels = (tasks.readTasks().targets ?? []).map((target) => target.label);
    // Build before test, which is `buildRunTargets`' own ordering rather than the manifest's.
    expect(labels).toEqual(["npm: build", "npm: test"]);
    // The first target is what the run button would run until something else is selected.
    expect(tasks.activeTarget()?.label).toBe("npm: build");
  });

  it("answers with no tasks for a workspace that declares none", async () => {
    bridge.fsReadText.mockResolvedValue(null);
    await act(async () => {
      await tasks.discoverTasks("/home/dev/empty");
    });
    // `[]` rather than `null`: a workspace that declares nothing is an answer, and the menu says so.
    expect(tasks.readTasks().targets).toEqual([]);
  });

  it("switches panes with the registry's own chords, and never from a window listener", () => {
    /* The legacy `useTerminalPaneShortcuts` attached a raw window `keydown`, so ⌘W closed a terminal pane
       from anywhere in the app — including over the settings popup, and in a packaged window where ⌘W is
       "close window". The four chords are registry entries marked `where: "element"` now, handled on the
       dock's own section. */
    for (const id of [
      "terminal.split",
      "terminal.closePane",
      "terminal.nextPane",
      "terminal.prevPane",
    ]) {
      expect(shortcuts.shortcutById(id)?.where).toBe("element");
    }
  });

  it("publishes a task's real exit code to the Output tab", async () => {
    await act(async () => {
      await dock.runTask("pnpm", ["vitest", "run"], "/home/dev/Archivezip");
    });
    const task = dock.readDock().lastTask;
    expect(task?.command).toBe("pnpm vitest run");
    expect(task?.stdout).toBe("ok\n");
    expect(task?.exitCode).toBe(0);
    expect(task?.done).toBe(true);
  });

  it("says Desktop_Core could not run it rather than reporting a silent success", async () => {
    bridge.runTaskCommand.mockResolvedValue(null);
    await act(async () => {
      await dock.runTask("pnpm", ["nope"], null);
    });
    const task = dock.readDock().lastTask;
    expect(task?.exitCode).toBeNull();
    expect(task?.stderr).toMatch(/could not run/i);
  });
});

describe("no surface reads a deleted fixture", () => {
  it("has no fixture module for the three rewritten regions", async () => {
    // The three files were deleted with their consumers. An import that came back would compile and quietly
    // reintroduce the design's numbers, so the absence is asserted rather than assumed.
    for (const path of ["@/fixtures/sessions", "@/fixtures/right-panel", "@/fixtures/terminal"]) {
      await expect(import(/* @vite-ignore */ path)).rejects.toThrow();
    }
  });
});

/** Silences the act() warning from the panels' own mount effects, which are not what these assert. */
await waitFor(() => undefined);
