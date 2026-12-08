import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { readFileSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  CONNECTIONS,
  CONNECTIONS_OFFLINE,
  EDITOR_STATUS,
  STATS,
  STATS_GPU_HOT,
  STATS_NO_MODEL,
  STATS_UNAVAILABLE,
  STATS_VRAM_CRITICAL,
  STATS_VRAM_WARN,
} from "@/fixtures/runtime";
import { AppShell } from "@/shell/AppShell";
import { resetLayout, useLayout } from "@/shell/layout";
import { publishAgentStatus, resetAgentHealth } from "@/shell/agent-health";
import { setCurrentFile } from "@/shell/open-file";
import { saveLocalModels } from "@/lib/local-models";
import type { LlamaCppStatus } from "@/lib/tauri-bridge";
import { publishProblems, resetProblems } from "@/shell/problems-store";
import {
  SAMPLE_INTERVAL_MS,
  publishRuntime,
  speak,
  startRuntimeFeed,
  stopRuntimeFeed,
  useRuntimeStore,
} from "@/shell/runtime";

/* 01-shell.md §1.1 and §1.2 acceptance, in one file because every line of both
 * lists is about the same five regions co-operating.
 *
 * Three traps this suite is written around:
 *
 *  - `css: false` in vitest.config.ts, so `getComputedStyle` returns "" for every
 *    property we author. Geometry is asserted as the class that carries it *plus*
 *    the stylesheet rule that gives that class its value — never as a measurement,
 *    which here would pass whatever the CSS said.
 *  - this environment's `localStorage` is a bare object with no methods, so
 *    `layout.ts`'s guarded writes silently no-op and a persistence assertion proves
 *    nothing. `stubStorage()` puts a real Storage over a Map.
 *  - `user-event` is not a dependency, and `fireEvent.click` does not move focus the
 *    way a real mousedown does. `click()` below closes that gap; without it the
 *    focus-restore path reads `document.activeElement === body` and the test would
 *    be measuring jsdom rather than the shell.
 */

/* The feed reads three bridge commands besides the window controls (the resident
 * model, its status channel, and the branch), and resolving the Workspace_Services
 * port reads three more. They all answer "nothing here", which is what a
 * bridge-less renderer really gets: the assertions below drive the bar through
 * `publishRuntime` instead. `isTauri` is false, so the probe never leaves the
 * process — a vi.mock that omitted these would throw inside the feed instead. */
vi.mock("@/lib/tauri-bridge", () => ({
  closeWindow: vi.fn(),
  minimizeWindow: vi.fn(),
  toggleMaximizeWindow: vi.fn(),
  llamacppStatus: vi.fn(async () => null),
  llamacppLoad: vi.fn(),
  localModelsSet: vi.fn(async () => undefined),
  onLlamaCppStatus: vi.fn(async () => () => undefined),
  gitStatus: vi.fn(async () => null),
  isTauri: vi.fn(() => false),
  agentPort: vi.fn(async () => null),
  agentStatus: vi.fn(async () => null),
  // `shell/connections.ts` reads this in an effect. Missing from a factory mock it does not fall back
  // to the real module — it rejects, once per mounted shell, as an unhandled rejection the suite
  // reported and no assertion noticed.
  agentRuntimeStatus: vi.fn(async () => null),
  // §11.1's crash banner subscribes to `agent://status` for the life of the shell, and reads the report
  // list when a crash lands. Both are event/IO seams, so both are stubbed rather than left to reject.
  onAgentStatus: vi.fn(async () => () => undefined),
  agentCrashReports: vi.fn(async () => []),
  fsListDir: vi.fn(async () => []),
}));

const bridge = await import("@/lib/tauri-bridge");

const THEME = readFileSync(path.resolve(__dirname, "../../styles/theme.css"), "utf-8");

function stubStorage(): Map<string, string> {
  const map = new Map<string, string>();
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: {
      getItem: (k: string) => map.get(k) ?? null,
      setItem: (k: string, v: string) => void map.set(k, v),
      removeItem: (k: string) => void map.delete(k),
    },
  });
  return map;
}

/** A real pointer focuses the button before the click lands. `fireEvent` self-wraps
 *  in act but a bare `.focus()` does not, and on a tooltip trigger it opens the
 *  tooltip — so the focus needs its own act or every click logs a warning. */
function click(el: HTMLElement) {
  act(() => {
    el.focus();
  });
  fireEvent.click(el);
}

/** A sample arriving mid-test is an external store write, so React needs the act. */
function publish(patch: Parameters<typeof publishRuntime>[0]) {
  act(() => {
    publishRuntime(patch);
  });
}

let stored: Map<string, string>;

beforeEach(() => {
  vi.mocked(bridge.isTauri).mockReturnValue(false);
  stored = stubStorage();
  resetLayout();
  resetProblems();
  resetAgentHealth();
  setCurrentFile(null);
  publishRuntime({ stats: STATS, connections: CONNECTIONS, editor: EDITOR_STATUS, engine: null });
  saveLocalModels([]);
  vi.clearAllMocks();
});

afterEach(() => {
  stopRuntimeFeed();
  resetProblems();
  resetAgentHealth();
  setCurrentFile(null);
});

function renderShell() {
  return render(
    <AppShell>
      <div data-testid="center">Center column</div>
    </AppShell>,
  );
}

describe("§1.1 the shell", () => {
  it("renders all five regions around a placeholder centre column", () => {
    renderShell();
    expect(screen.getByRole("banner")).toBeInTheDocument();
    expect(screen.getByRole("complementary", { name: "Sessions" })).toBeInTheDocument();
    expect(screen.getByTestId("center")).toBeInTheDocument();
    expect(screen.getByRole("complementary", { name: "Workspace panel" })).toBeInTheDocument();
    expect(screen.getByRole("contentinfo", { name: "Status" })).toBeInTheDocument();
    // Closed by default, and absent rather than hidden — a hidden dock would still
    // take its 238px out of the centre column.
    expect(screen.queryByRole("region", { name: "Terminal" })).not.toBeInTheDocument();
  });

  it("mounts and unmounts the right panel and the terminal on their toggles", async () => {
    renderShell();

    click(screen.getByRole("button", { name: "Toggle right panel" }));
    expect(
      screen.queryByRole("complementary", { name: "Workspace panel" }),
    ).not.toBeInTheDocument();

    click(screen.getByRole("button", { name: "Toggle terminal" }));
    /* Awaited because the dock is lazy now — 06-polish.md §6.4 keeps xterm and the terminal manager out
       of the initial chunk, so the region arrives one microtask after the toggle. The `Suspense` fallback
       holds its 238px in the meantime, which is why the chrome assertions below still hold. */
    expect(await screen.findByRole("region", { name: "Terminal" })).toBeInTheDocument();

    // Neither toggle can move the chrome: all three are shrink-0 rows.
    expect(screen.getByRole("banner")).toBeInTheDocument();
    expect(screen.getByRole("contentinfo", { name: "Status" })).toBeInTheDocument();
  });

  it("persists the toggles across a reload", async () => {
    renderShell();
    click(screen.getByRole("button", { name: "Toggle terminal" }));
    click(screen.getByRole("button", { name: "Toggle right panel" }));

    // Written, not merely held in memory — the half the bare-object localStorage
    // would otherwise make vacuous.
    expect(JSON.parse(stored.get("zoc.shell.layout")!)).toMatchObject({
      terminalOpen: true,
      rightPanelOpen: false,
    });

    // And read back: a fresh module instance must hydrate from that blob.
    vi.resetModules();
    const fresh = await import("@/shell/layout");
    expect(fresh.useLayout.getState()).toMatchObject({
      terminalOpen: true,
      rightPanelOpen: false,
    });
  });

  it("discards a stored tab name that is no longer a tab", async () => {
    stored.set(
      "zoc.shell.layout",
      JSON.stringify({ rightPanelTab: "outline", terminalTab: "output" }),
    );
    vi.resetModules();
    const fresh = await import("@/shell/layout");
    /* "outline" is not a right-panel view — the outline belongs to the file the Code Popup has open.
       `??` would have let the string through and rendered a panel header with no body under it. ("tools"
       used to be this test's example; it is a real tab now.) */
    expect(fresh.useLayout.getState().rightPanelTab).toBe("changes");
  });

  it("shows §11.1's crash banner when the sidecar dies, and clears it when it is back", () => {
    renderShell();
    /* `agent://status` was a live channel with no listener: a crashed sidecar showed up as requests that
       quietly stopped working. The rule — including the auto-dismiss on `running` — is
       `lib/crash-recovery.ts`'s, and this asserts the shell renders it. */
    act(() => {
      publishAgentStatus(
        { running: false, status: "crashed", last_error: "exited with code 1" } as never,
        true,
      );
    });
    expect(screen.getByText(/Agent crashed/)).toBeInTheDocument();
    expect(screen.getByText(/exited with code 1/)).toBeInTheDocument();

    act(() => {
      publishAgentStatus({ running: true, status: "running", last_error: null } as never, false);
    });
    expect(screen.queryByText(/Agent crashed/)).not.toBeInTheDocument();
  });

  it("collapses the sidebar to a rail, by width alone", () => {
    renderShell();
    expect(screen.getByRole("complementary", { name: "Sessions" }).className).toContain(
      "w-sidebar",
    );

    click(screen.getByRole("button", { name: "Toggle sidebar" }));
    /* Collapsed used to be `w-0`, which took the New button and the three nav destinations with it — a
       problem on a narrow window, where `useViewport` collapses the sidebar without the user pressing
       anything. It is a 44px rail now, and the way back is on it. */
    const rail = screen.getByRole("complementary", { name: "Sessions" });
    expect(rail.className).toContain("w-[44px]");
    expect(screen.getByRole("button", { name: "New session" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Expand the sidebar" })).toBeInTheDocument();
    // §1.1: "animates width only (no opacity flicker)".
    expect(rail.className).toContain("transition-[width]");
    expect(rail.className).not.toMatch(/opacity-|transition-opacity|transition-all/);
  });

  it("calls the mocked window controls", () => {
    vi.mocked(bridge.isTauri).mockReturnValue(true);
    renderShell();
    click(screen.getByRole("button", { name: "Minimise" }));
    click(screen.getByRole("button", { name: "Maximise" }));
    click(screen.getByRole("button", { name: "Close" }));
    expect(bridge.minimizeWindow).toHaveBeenCalledOnce();
    expect(bridge.toggleMaximizeWindow).toHaveBeenCalledOnce();
    expect(bridge.closeWindow).toHaveBeenCalledOnce();
  });

  it("grants the 2px accent-soft focus ring globally", () => {
    // css:false means the ring cannot be measured, so assert the one rule that
    // grants it to every control at once.
    expect(THEME).toMatch(
      /:focus-visible\s*\{[^}]*outline:\s*2px solid var\(--color-accent-soft\)/,
    );
  });
});

describe("§1.2 the status bar", () => {
  it("is 26px tall and sits below the terminal dock, never over it", async () => {
    useLayout.setState({ terminalOpen: true });
    renderShell();
    const bar = screen.getByRole("contentinfo", { name: "Status" });
    expect(bar.className).toContain("h-statusbar");
    expect(THEME).toMatch(/--h-statusbar:\s*26px/);

    // Overlap is a layout question css:false cannot answer, so assert the
    // structural property that makes it impossible: the dock precedes the bar in
    // document order and neither is positioned out of flow.
    const dock = await screen.findByRole("region", { name: "Terminal" });
    expect(bar.compareDocumentPosition(dock) & Node.DOCUMENT_POSITION_PRECEDING).toBeTruthy();
    expect(bar.className).not.toMatch(/absolute|fixed/);
    expect(dock.className).not.toMatch(/absolute|fixed/);
  });

  it("spells each meter's value out in its accessible name", () => {
    renderShell();
    expect(
      screen.getByRole("button", { name: "RAM 18.9 of 32 gigabytes used" }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "VRAM 11.4 of 24 gigabytes used" }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "GPU 78 percent, 62 degrees used" }),
    ).toBeInTheDocument();
  });

  it("draws the remaining seven items", () => {
    /* The two counts are real diagnostics now, not the `problems: 2` that used to be seeded from
       `fixtures/runtime.ts`, and the language is the open file's extension rather than a constant. */
    act(() => {
      publishProblems([
        {
          source: "typescript",
          file: "/w/src/app.ts",
          line: 3,
          column: 1,
          severity: "warning",
          message: "unused",
        },
        {
          source: "eslint",
          file: "/w/src/app.ts",
          line: 9,
          column: 2,
          severity: "warning",
          message: "prefer const",
        },
      ]);
    });
    renderShell();
    /* After the mount, not before: `AppShell` publishes whichever file its viewer has open, and on mount
       that is none — a value seeded first would be cleared by that effect. */
    act(() => {
      setCurrentFile("/w/src/app.ts");
    });
    const bar = screen.getByRole("contentinfo", { name: "Status" });
    expect(within(bar).getByText("qwen3-coder-30b · Q4_K_M")).toBeInTheDocument();
    expect(within(bar).getByRole("button", { name: "2 problems" })).toBeInTheDocument();
    expect(within(bar).getByRole("button", { name: "0 errors" })).toBeInTheDocument();
    expect(within(bar).getByText("zoc/fix-stream-tail")).toBeInTheDocument();
    expect(within(bar).getByText("UTF-8")).toBeInTheDocument();
    expect(within(bar).getByText("TypeScript")).toBeInTheDocument();
    expect(within(bar).getByRole("button", { name: "5 MCP servers" })).toBeInTheDocument();
    expect(within(bar).getByRole("button", { name: "Connection: Connected" })).toBeInTheDocument();
  });

  it("starts at zero problems, because nothing has been checked yet", () => {
    renderShell();
    const bar = screen.getByRole("contentinfo", { name: "Status" });
    /* The old seed claimed two problems on a machine that had never run a checker. Zero-until-checked is
       the honest state, and the Problems view is where a check is started. */
    expect(within(bar).getByRole("button", { name: "0 problems" })).toBeInTheDocument();
  });

  it("sends the problem count to the Problems view, opening the panel if shut", () => {
    act(() => {
      publishProblems([
        {
          source: "typescript",
          file: "/w/a.ts",
          line: 1,
          column: 1,
          severity: "error",
          message: "boom",
        },
      ]);
    });
    useLayout.setState({ rightPanelOpen: false, rightPanelTab: "changes" });
    renderShell();

    click(screen.getByRole("button", { name: "1 problem" }));
    expect(useLayout.getState().rightPanelOpen).toBe(true);
    expect(useLayout.getState().rightPanelTab).toBe("problems");
  });

  it("hides encoding and language together when there is no file open", () => {
    publishRuntime({ editor: { ...EDITOR_STATUS, encoding: null, language: null } });
    renderShell();
    const bar = screen.getByRole("contentinfo", { name: "Status" });
    expect(within(bar).queryByText("UTF-8")).not.toBeInTheDocument();
    expect(within(bar).queryByText("TypeScript")).not.toBeInTheDocument();
    // The branch is repo context, not file context, and stays.
    expect(within(bar).getByText("zoc/fix-stream-tail")).toBeInTheDocument();
  });

  it("keeps the connection dot static unless reconnecting", () => {
    renderShell();
    const dot = () =>
      screen.getByRole("button", { name: /^Connection:/ }).querySelector("span[aria-hidden]")!;
    expect(dot().className).not.toContain("animate-pulse");

    publish({ connections: { ...CONNECTIONS, state: "reconnecting" } });
    expect(dot().className).toContain("animate-pulse");

    // …and reduce motion flattens that to one 1ms pass ending on the 100%
    // keyframe — a solid dot, which is §1.2's "the connection dot does not pulse"
    // with no dedicated opt-out to forget.
    expect(THEME).toMatch(/animation-iteration-count:\s*1\s*!important/);
    expect(THEME).toMatch(/transition-duration:\s*1ms\s*!important/);
  });
});

describe("§1.2 degraded states", () => {
  it("shows the native crash reason and clears its endpoint until an explicit model reload", async () => {
    saveLocalModels([{ id: "imported", name: "Imported model", path: "/models/imported.gguf" }]);
    const crashed: LlamaCppStatus = {
      running: false,
      state: "error",
      loaded_model_id: null,
      loaded_model_path: null,
      base_url: null,
      port: null,
      host: "127.0.0.1",
      n_gpu_layers: null,
      n_ctx: null,
      n_threads: null,
      n_batch: null,
      temperature: null,
      top_p: null,
      top_k: null,
      repeat_penalty: null,
      max_tokens: null,
      flash_attn: null,
      last_error: "Engine process ended unexpectedly",
    };
    const ready: LlamaCppStatus = {
      ...crashed,
      running: true,
      state: "ready",
      loaded_model_id: "imported",
      base_url: "http://127.0.0.1:18080",
      port: 18080,
      last_error: null,
    };
    vi.mocked(bridge.llamacppLoad).mockResolvedValueOnce(ready);
    publishRuntime({ stats: STATS_NO_MODEL, engine: crashed });
    renderShell();
    const notice = document.querySelector('[aria-label="Local model status"]')!;
    expect(notice).toHaveAttribute("data-model-state", "error");
    expect(notice).toHaveAttribute("data-model-endpoint", "");
    expect(notice).toHaveTextContent("Engine process ended unexpectedly");
    expect(bridge.llamacppLoad).not.toHaveBeenCalled();
    fireEvent.click(
      within(notice as HTMLElement).getByRole("button", { name: "Load Imported model" }),
    );
    await waitFor(() => expect(bridge.llamacppLoad).toHaveBeenCalledOnce());
    expect(vi.mocked(bridge.llamacppLoad).mock.calls[0].slice(0, 2)).toEqual([
      "imported",
      "/models/imported.gguf",
    ]);
    publish({ stats: STATS, engine: ready });
    expect(document.querySelector('[aria-label="Local model status"]')).not.toBeInTheDocument();
  });

  it("reads 'No model' with nothing loaded, and cannot unload", () => {
    publishRuntime({ stats: STATS_NO_MODEL });
    renderShell();
    expect(screen.getByText("No model")).toBeInTheDocument();

    click(screen.getByRole("button", { name: "RAM 18.9 of 32 gigabytes used" }));
    expect(screen.getByRole("button", { name: "Unload model" })).toBeDisabled();
  });

  it("escalates the VRAM reading to warn and then to del", () => {
    publishRuntime({ stats: STATS_VRAM_WARN });
    renderShell();
    // One `tone` drives both the fill and the value, so the text proves both.
    expect(screen.getByText("21.0 / 24 GB").className).toContain("text-warn");

    publish({ stats: STATS_VRAM_CRITICAL });
    expect(screen.getByText("23.2 / 24 GB").className).toContain("text-del");
  });

  it("takes the GPU meter's tone from temperature, not utilisation", () => {
    // 99% and 84°C: a busy GPU is not a warning, a hot one is.
    publishRuntime({ stats: STATS_GPU_HOT });
    renderShell();
    expect(screen.getByText("99% · 84°C").className).toContain("text-warn");
  });

  it("draws an em dash rather than a zeroed bar when the probe is silent", () => {
    publishRuntime({ stats: STATS_UNAVAILABLE });
    renderShell();
    expect(screen.getByRole("button", { name: "RAM unavailable" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "VRAM unavailable" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "GPU unavailable" })).toBeInTheDocument();
    expect(screen.getByText("No model")).toBeInTheDocument();
  });

  it("reads Offline when the whole feed is down", () => {
    publishRuntime({ connections: CONNECTIONS_OFFLINE });
    renderShell();
    expect(screen.getByRole("button", { name: "Connection: Offline" })).toBeInTheDocument();
  });
});

describe("§1.2 the popovers", () => {
  it("opens the resource panel from a meter, closes on Escape, and gives focus back", async () => {
    renderShell();
    const vram = screen.getByRole("button", { name: "VRAM 11.4 of 24 gigabytes used" });

    click(vram);
    const panel = screen.getByRole("dialog", { name: "System resources" });
    expect(within(panel).getByText("VRAM · RTX 4090")).toBeInTheDocument();

    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.queryByRole("dialog", { name: "System resources" })).not.toBeInTheDocument();
    // §1.2: "focus returns to the meter that opened it." Radix restores focus to a
    // *trigger* and these panels have none, so this exercises the hand-rolled path
    // in `useOpenerFocus` — which Radix defers by a task, hence the wait.
    await waitFor(() => expect(vram).toHaveFocus());
  });

  it("computes the VRAM legend so its four rows sum to capacity", () => {
    renderShell();
    click(screen.getByRole("button", { name: "VRAM 11.4 of 24 gigabytes used" }));
    const panel = screen.getByRole("dialog", { name: "System resources" });

    for (const [name, value] of [
      ["Model weights", "8.1 GB"],
      ["K/V cache", "1.8 GB"],
      ["Other GPU apps", "1.5 GB"],
      ["Free", "12.6 GB"],
    ]) {
      expect(within(panel).getByText(name)).toBeInTheDocument();
      expect(within(panel).getByText(value)).toBeInTheDocument();
    }
    // 8.1 + 1.8 + 1.5 + 12.6 = 24.0, the capacity in the caption above them — so
    // Free really is the computed remainder and not a fourth reading.
    expect(within(panel).getByText("11.4 / 24.0 GB")).toBeInTheDocument();
  });

  it("swaps to the connections panel, never showing both", () => {
    renderShell();
    click(screen.getByRole("button", { name: "RAM 18.9 of 32 gigabytes used" }));
    expect(screen.getByRole("dialog", { name: "System resources" })).toBeInTheDocument();

    click(screen.getByRole("button", { name: "5 MCP servers" }));
    expect(screen.queryByRole("dialog", { name: "System resources" })).not.toBeInTheDocument();
    const panel = screen.getByRole("dialog", { name: "Connections" });
    expect(within(panel).getByText("8 of 10 online")).toBeInTheDocument();
  });

  it("expands a failed row to its last error and a Retry", () => {
    renderShell();
    click(screen.getByRole("button", { name: "5 MCP servers" }));
    const panel = screen.getByRole("dialog", { name: "Connections" });

    const summary = within(panel).getByText("postgres").closest("summary")!;
    const error = within(panel).getByText(/initialize timed out after 10s/);
    // Present in the DOM but unreachable — `toBeVisible` is what knows about a
    // closed `<details>`; `getByText` alone would pass before and after the click.
    expect(error).not.toBeVisible();

    fireEvent.click(summary);
    expect(error).toBeVisible();
    expect(within(panel).getByRole("button", { name: "Retry" })).toBeVisible();

    // Healthy rows are plain buttons and never expand.
    expect(within(panel).getByText("git").closest("summary")).toBeNull();
  });
});

describe("§1.2 the feed", () => {
  it("commits once per sample interval", () => {
    vi.useFakeTimers();
    try {
      const commits = vi.fn();
      const unsubscribe = useRuntimeStore.subscribe(commits);
      startRuntimeFeed();
      act(() => {
        vi.advanceTimersByTime(SAMPLE_INTERVAL_MS * 5);
      });
      unsubscribe();
      // Exactly 5, not "at most 5": a feed that had stopped ticking would also
      // satisfy an upper bound.
      expect(commits).toHaveBeenCalledTimes(5);
    } finally {
      stopRuntimeFeed();
      vi.useRealTimers();
    }
  });

  it("does not stack samplers across repeated starts", () => {
    vi.useFakeTimers();
    try {
      const commits = vi.fn();
      const unsubscribe = useRuntimeStore.subscribe(commits);
      // StrictMode double-mounts, and the shell remounts on every screen change.
      for (let i = 0; i < 5; i += 1) startRuntimeFeed();
      act(() => {
        vi.advanceTimersByTime(SAMPLE_INTERVAL_MS);
      });
      unsubscribe();
      // Five starts, one interval — otherwise §1.2's 60s soak grows linearly.
      expect(commits).toHaveBeenCalledTimes(1);
    } finally {
      stopRuntimeFeed();
      vi.useRealTimers();
    }
  });
});

describe("speak", () => {
  it("turns a drawn reading into a spoken one", () => {
    expect(speak("18.9 / 32 GB")).toBe("18.9 of 32 gigabytes");
    expect(speak("78% · 62°C")).toBe("78 percent, 62 degrees");
    // Nothing to expand: passes through rather than mangling.
    expect(speak("5")).toBe("5");
  });
});
