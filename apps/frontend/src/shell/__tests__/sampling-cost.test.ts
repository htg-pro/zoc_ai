/**
 * What the app costs while nobody is asking it for anything — 01-shell.md §1.2, 06-polish.md §6.4.
 *
 * Two samplers run for the whole life of the window: a 1 Hz hardware probe and a 10 s connections pass.
 * Neither was free and neither was bounded, which is the shape of "the app feels slow for no reason":
 *
 *   - `GET /v1/mcp/servers` runs a full `control.refresh()` in the runtime, reconciling every configured
 *     MCP peer. `overview-loader.ts` carried a written warning not to put it behind a timer without a
 *     cache; `shell/connections.ts` then put it behind a 10 s timer. Six reconciliations a minute, for a
 *     popover that opens on click, plus two in the same instant on every cold start.
 *   - Both timers kept sampling with the window hidden — a minimised desktop app doing an HTTP round trip
 *     a second for meters nobody can see.
 *
 * These are the assertions that keep both fixed. They are about *how many requests happen*, not about
 * what the payloads mean, which is `runtime-feed.test.ts`'s job.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  fetchMcpServers,
  invalidateMcpServers,
  MCP_BACKGROUND_MAX_AGE_MS,
  reloadMcp,
  updateMcpTool,
} from "@/lib/mcp-client";
import { startRuntimeFeed, stopRuntimeFeed } from "@/shell/runtime";

/** The runtime endpoint the client resolves before every call. Mocked so nothing touches a socket. */
vi.mock("@/lib/runtime-endpoint", () => ({
  resolveRuntimeEndpoint: () => Promise.resolve({ baseUrl: "http://127.0.0.1:3011", token: "t" }),
  runtimeAuthHeaders: () => ({ authorization: "Bearer t" }),
}));

/** How many times the transport was actually hit, which is the whole point of this file. */
let calls = 0;

function answer(body: unknown): Response {
  return { ok: true, status: 200, json: () => Promise.resolve(body) } as unknown as Response;
}

beforeEach(() => {
  calls = 0;
  invalidateMcpServers();
  vi.stubGlobal(
    "fetch",
    vi.fn((_url: string, init?: RequestInit) => {
      calls += 1;
      // The tool PATCH answers with a tool; every other route here answers with servers.
      return Promise.resolve(
        init?.method === "PATCH"
          ? answer({ tool: { name: "fs.read", enabled: false } })
          : answer({ servers: [{ id: "filesystem", tools: [] }] }),
      );
    }),
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
  invalidateMcpServers();
});

describe("the MCP servers read", () => {
  it("collapses concurrent callers into one reconciliation", async () => {
    // A cold start does exactly this: the Overview tile and the status bar's first connections pass both
    // fire on mount. Without single-flight that is two `control.refresh()` calls back to back.
    const [a, b, c] = await Promise.all([
      fetchMcpServers(),
      fetchMcpServers(MCP_BACKGROUND_MAX_AGE_MS),
      fetchMcpServers(),
    ]);
    expect(calls).toBe(1);
    // And all three get the same answer, rather than two of them getting `undefined`.
    expect(a).toEqual(b);
    expect(b).toEqual(c);
  });

  it("serves a background poll from cache and never a settings page", async () => {
    await fetchMcpServers();
    expect(calls).toBe(1);

    // The 10 s connections timer, four ticks in a row: all four inside the 30 s window, no new requests.
    for (let tick = 0; tick < 4; tick += 1) {
      await fetchMcpServers(MCP_BACKGROUND_MAX_AGE_MS);
    }
    expect(calls).toBe(1);

    // A settings page passes no age, so it always pays for the truth — it may have just written a config
    // file, and a 30 s-old answer would show the user their old servers.
    await fetchMcpServers();
    expect(calls).toBe(2);
  });

  it("stops serving an answer older than the caller accepts", async () => {
    vi.useFakeTimers();
    try {
      await fetchMcpServers();
      expect(calls).toBe(1);
      vi.advanceTimersByTime(MCP_BACKGROUND_MAX_AGE_MS + 1);
      await fetchMcpServers(MCP_BACKGROUND_MAX_AGE_MS);
      expect(calls).toBe(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps the cache honest across the two writes that change what a read returns", async () => {
    // A reload *is* a fresh read of every server, so it seeds the cache — otherwise the next background
    // poll would hand back pre-reload statuses for up to 30 s.
    await reloadMcp();
    expect(calls).toBe(1);
    await fetchMcpServers(MCP_BACKGROUND_MAX_AGE_MS);
    expect(calls).toBe(1);

    // A tool toggle changes a field inside the cached `tools` array, so it must drop it.
    await updateMcpTool("fs.read", { enabled: false });
    expect(calls).toBe(2);
    await fetchMcpServers(MCP_BACKGROUND_MAX_AGE_MS);
    expect(calls).toBe(3);
  });
});

/** Let real timers and their microtasks run for `ms`. */
function settle(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

describe("the samplers stop while the window is hidden", () => {
  /** jsdom's `visibilityState` is a getter on the prototype, so it is overridden rather than assigned. */
  function setHidden(hidden: boolean): void {
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      get: () => (hidden ? "hidden" : "visible"),
    });
    document.dispatchEvent(new Event("visibilitychange"));
  }

  afterEach(() => {
    setHidden(false);
    stopRuntimeFeed();
  });

  it("skips the tick with the window hidden and catches up when it returns", async () => {
    /* Real timers with a 20 ms interval rather than fake ones: the probe's first step is
     * `getWorkspaceServicesClient`, whose endpoint resolution awaits a dynamic `import()` of the Tauri
     * API, and a module load is not a timer — under `vi.useFakeTimers` the whole probe stays pending and
     * the test measures nothing. Twenty milliseconds keeps the case at a tenth of a second. */
    let probes = 0;
    const snapshot = {
      cpu_percent: 12,
      ram_used_gb: 8,
      ram_total_gb: 32,
      gpu_vram_used_mb: 1024,
      gpu_vram_total_mb: 24576,
      llm_tokens_per_second: null,
      llm_inference_active: false,
    };
    // `jsonFetch` reads `content-type` off the response, so the stub carries real `Headers` — without
    // them every probe throws, `MAX_CONSECUTIVE_FAILURES` stops the sampler after three ticks, and the
    // hidden-window assertion passes for the wrong reason.
    vi.stubGlobal(
      "fetch",
      vi.fn((url: unknown) => {
        if (String(url).includes("/v1/hardware")) probes += 1;
        return Promise.resolve({
          ok: true,
          status: 200,
          headers: new Headers({ "content-type": "application/json" }),
          json: () => Promise.resolve({ snapshot, servers: [] }),
        } as unknown as Response);
      }),
    );

    startRuntimeFeed(20);
    await settle(150);
    const whileVisible = probes;
    expect(whileVisible).toBeGreaterThan(1);

    setHidden(true);
    await settle(150);
    // Skipping is the whole point: this is the assertion that fails if the guard leaves the tick.
    expect(probes).toBe(whileVisible);

    setHidden(false);
    await settle(60);
    // And the bar does not wait out an interval before it stops showing pre-hide numbers.
    expect(probes).toBeGreaterThan(whileVisible);
  });

  it("leaves no visibility listener behind, so a remount does not double the samplers", () => {
    const added = vi.spyOn(document, "addEventListener");
    const removed = vi.spyOn(document, "removeEventListener");
    try {
      startRuntimeFeed(1000);
      stopRuntimeFeed();
      const listens = (spy: typeof added) =>
        spy.mock.calls.filter(([event]) => event === "visibilitychange").length;
      // §1.2's acceptance criterion is a flat listener count over a 60 s soak, and StrictMode mounts the
      // shell twice — so the stop path has to undo exactly what the start path did.
      expect(listens(added)).toBe(1);
      expect(listens(removed)).toBe(1);
    } finally {
      added.mockRestore();
      removed.mockRestore();
    }
  });
});
