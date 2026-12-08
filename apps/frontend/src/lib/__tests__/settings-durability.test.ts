/**
 * Settings survive a restart, and survive it without `localStorage` — ui-rebuild UR4.1, UR4.2.
 *
 * Feature: zoc-ui-rebuild, tasks 6.2 and 6.4.
 *
 * "Durable" was the claim the old settings system could not honour and did not fail: both scopes
 * lived in `localStorage`, so "it persisted" and "the browser happened to keep it" were the same
 * observation. 6.4 asks for the two to be separated, and the only way to do that is to clear the
 * cache and read again.
 *
 * ## What "a restart" means here
 *
 * `vi.resetModules()` and a fresh import. The module-scope cache is what a restart destroys, and it
 * is the one thing a same-module test cannot exercise: every read after a `setSetting` in a live
 * module answers from memory whether or not anything reached disk.
 *
 * The fake `disk` below stands in for Desktop_Core, and `settings_scope_get`/`_set`'s real
 * behaviour is asserted in Rust (`workspace.rs`'s `user_settings_round_trip_…` and
 * `workspace_settings_live_in_the_project_…`). Splitting it that way is deliberate: the file
 * layout, the read-modify-write and the `.zoc/settings.json` path are claims about a filesystem,
 * and mocking them here would only assert the mock.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";

const bridge = vi.hoisted(() => ({
  isTauri: vi.fn(() => true),
  settingsScopeGet: vi.fn(),
  settingsScopeSet: vi.fn(),
}));

vi.mock("@/lib/tauri-bridge", () => bridge);

/** Desktop_Core's two scopes, as files that outlive the module and the storage. */
const disk = new Map<string, Record<string, unknown>>();

function fakeStorage(): Storage {
  const map = new Map<string, string>();
  return {
    getItem: (k: string) => map.get(k) ?? null,
    setItem: (k: string, v: string) => void map.set(k, String(v)),
    removeItem: (k: string) => void map.delete(k),
    clear: () => map.clear(),
    key: (i: number) => Array.from(map.keys())[i] ?? null,
    get length() {
      return map.size;
    },
  } as Storage;
}

type Module = typeof import("@/lib/settings");

/** A restart: the module cache and `localStorage` are both new, `disk` is not. */
async function restart(): Promise<Module> {
  vi.resetModules();
  vi.stubGlobal("localStorage", fakeStorage());
  return import("@/lib/settings");
}

beforeEach(() => {
  disk.clear();
  bridge.isTauri.mockReturnValue(true);
  bridge.settingsScopeGet.mockReset();
  bridge.settingsScopeSet.mockReset();
  bridge.settingsScopeGet.mockImplementation(async (scope: string) => disk.get(scope) ?? {});
  bridge.settingsScopeSet.mockImplementation(
    async (scope: string, values: Record<string, unknown>) => {
      disk.set(scope, { ...values });
      return values;
    },
  );
});

describe("Feature: zoc-ui-rebuild, task 6.4: a value survives a restart", () => {
  it("reads back after the module cache and localStorage are both gone", async () => {
    const first = await restart();
    first.setSetting("user", "editor.fontSize", 17);
    first.setSetting("workspace", "editor.minimap", true);
    // The write is debounced, so the flush is the caller saying "I need it on disk now".
    await first.flushSettings();

    const second = await restart();
    // Before hydration the cache is empty — which is the whole point: the value is
    // not in `localStorage` any more, and this is where the old system lost it.
    expect(second.getSetting("editor.fontSize")).toBe(13);

    await second.hydrateSettings();

    expect(second.getSetting("editor.fontSize")).toBe(17);
    expect(second.getSetting("editor.minimap")).toBe(true);
    // And the precedence is restored, not just the values: `effectiveSource` is how
    // the Settings page labels a row, and a scope that hydrated into the wrong one
    // would read back correctly while pointing the user at the wrong control.
    expect(second.effectiveSource("editor.fontSize")).toBe("user");
    expect(second.effectiveSource("editor.minimap")).toBe("workspace");
  });

  it("keeps workspace-over-user precedence across the restart", async () => {
    const first = await restart();
    first.setSetting("user", "agent.autonomy", "Low");
    first.setSetting("workspace", "agent.autonomy", "High");
    await first.flushSettings();

    const second = await restart();
    await second.hydrateSettings();

    expect(second.getSetting("agent.autonomy")).toBe("High");
    expect(second.effectiveSource("agent.autonomy")).toBe("workspace");
    // Resetting the project override falls back to the user value — from disk, not
    // from a default. A hydration that merged the scopes into one would return "High"
    // here, or the registry default.
    second.resetSetting("workspace", "agent.autonomy");
    expect(second.getSetting("agent.autonomy")).toBe("Low");
  });

  it("reports whether hydration changed anything, so boot re-applies only when it did", async () => {
    const first = await restart();
    first.setSetting("user", "agent.defaultMode", "plan");
    await first.flushSettings();

    const second = await restart();
    // `App.tsx` calls `applyEffectiveSettings({ includeMode: true })` on a `true`.
    // Doing it unconditionally would reset a mode the user changed while boot was
    // still awaiting the disk read.
    expect(await second.hydrateSettings()).toBe(true);
    expect(await second.hydrateSettings()).toBe(false);
  });

  it("writes a pre-6.2 install's localStorage scope up to disk rather than dropping it", async () => {
    const first = await restart();
    first.setSetting("user", "editor.stickyScroll", true);
    // The state an existing install boots in: the value is in the cache, and disk
    // has never heard of it.
    disk.clear();

    expect(await first.hydrateSettings()).toBe(false);
    expect(disk.get("user")).toEqual({ "editor.stickyScroll": true });
    expect(first.getSetting("editor.stickyScroll")).toBe(true);
  });

  it("keeps the cache when Desktop_Core cannot answer at all", async () => {
    bridge.settingsScopeGet.mockResolvedValue(null);
    const app = await restart();
    app.setSetting("user", "editor.fontSize", 20);

    await app.hydrateSettings();

    // `null` is a failed call, not an empty file. Treating the two alike would blank
    // every setting on a transient IPC error.
    expect(app.getSetting("editor.fontSize")).toBe(20);
    expect(bridge.settingsScopeSet).not.toHaveBeenCalledWith("user", {});
  });

  it("persists the sanitized copy, and coalesces a burst into one write per scope", async () => {
    const app = await restart();
    app.setSetting("user", "editor.fontSize", 14);
    app.setSetting("user", "editor.fontSize", 15);
    app.setSetting("user", "editor.fontSize", 16);
    // Out of range for the spec, so the store never held it — and disk must not either.
    app.setSetting("user", "editor.fontSize", 99);

    await app.flushSettings();

    expect(bridge.settingsScopeSet).toHaveBeenCalledTimes(1);
    expect(disk.get("user")).toEqual({ "editor.fontSize": 16 });
  });

  it("touches no disk outside the desktop shell", async () => {
    bridge.isTauri.mockReturnValue(false);
    const app = await restart();
    app.setSetting("user", "editor.minimap", true);
    await app.flushSettings();

    // The browser preview has no Desktop_Core, and a scheduled write there would be
    // a timer firing into a Tauri that is not there. `localStorage` still answers.
    expect(bridge.settingsScopeSet).not.toHaveBeenCalled();
    expect(await app.hydrateSettings()).toBe(false);
    expect(app.getSetting("editor.minimap")).toBe(true);
  });
});

describe("Feature: zoc-ui-rebuild, task 6.2: opening another project reloads its scope", () => {
  it("persists an edit made immediately after an empty flush", async () => {
    const app = await restart();
    const empty = app.flushSettings();
    app.setSetting("workspace", "editor.fontSize", 18);
    await app.flushSettings();
    await empty;
    expect(disk.get("workspace")).toEqual({ "editor.fontSize": 18 });
  });

  it("blocks a workspace switch on an in-flight automatic write, keeping its retry in the old root", async () => {
    vi.useFakeTimers();
    try {
      const app = await restart();
      let root = "/old";
      let failFirst = true;
      let rejectWrite!: (cause: Error) => void;
      const writing = new Promise<void>((_resolve, reject) => {
        rejectWrite = reject;
      });
      bridge.settingsScopeSet.mockImplementation(
        async (scope: string, values: Record<string, unknown>) => {
          const targetRoot = root;
          if (failFirst) {
            failFirst = false;
            await writing;
          }
          disk.set(`${targetRoot}:${scope}`, { ...values });
          return values;
        },
      );
      app.setSetting("workspace", "editor.fontSize", 18);
      await vi.advanceTimersByTimeAsync(250);
      expect(bridge.settingsScopeSet).toHaveBeenCalledTimes(1);
      const switching = app.flushSettings().then(() => {
        root = "/new";
      });
      await Promise.resolve();
      expect(root).toBe("/old");
      rejectWrite(new Error("disk is full"));
      await expect(switching).rejects.toThrow("disk is full");
      expect(root).toBe("/old");
      await app.flushSettings();
      expect(disk.get("/old:workspace")).toEqual({ "editor.fontSize": 18 });
      expect(disk.has("/new:workspace")).toBe(false);
      root = "/new";
      await app.reloadWorkspaceScope(true);
      app.setSetting("workspace", "editor.fontSize", 20);
      await app.flushSettings();
      expect(disk.get("/new:workspace")).toEqual({ "editor.fontSize": 20 });
      expect(disk.get("/old:workspace")).toEqual({ "editor.fontSize": 18 });
    } finally {
      vi.useRealTimers();
    }
  });

  it("drains edits queued during a write before a concurrent flush can complete", async () => {
    const app = await restart();
    let finishWrite!: () => void;
    const writing = new Promise<void>((resolve) => {
      finishWrite = resolve;
    });
    bridge.settingsScopeSet.mockImplementationOnce(
      async (scope: string, values: Record<string, unknown>) => {
        await writing;
        disk.set(scope, { ...values });
        return values;
      },
    );
    app.setSetting("workspace", "editor.fontSize", 14);
    const first = app.flushSettings();
    app.setSetting("workspace", "editor.fontSize", 18);
    const concurrent = app.flushSettings();
    finishWrite();
    await Promise.all([first, concurrent]);
    expect(bridge.settingsScopeSet).toHaveBeenCalledTimes(2);
    expect(disk.get("workspace")).toEqual({ "editor.fontSize": 18 });
  });

  it("clears the previous workspace's overrides even when reading the new root fails", async () => {
    const app = await restart();
    app.setSetting("workspace", "agent.autonomy", "High");
    await app.flushSettings();
    bridge.settingsScopeGet.mockResolvedValue(null);
    await expect(app.reloadWorkspaceScope(true)).rejects.toThrow(/settings are unavailable/);
    expect(app.effectiveSource("agent.autonomy")).toBe("default");
  });

  it("retains a failed pending write so the next explicit flush can retry it", async () => {
    const app = await restart();
    app.setSetting("workspace", "editor.fontSize", 18);
    bridge.settingsScopeSet.mockRejectedValueOnce(new Error("disk is full"));
    await expect(app.flushSettings()).rejects.toThrow("disk is full");
    await app.flushSettings();
    expect(disk.get("workspace")).toEqual({ "editor.fontSize": 18 });
  });
  it("takes the new project's file, empty included, and never writes the old one's up", async () => {
    const app = await restart();
    app.setSetting("workspace", "agent.autonomy", "High");
    await app.flushSettings();
    // The project being opened has no `.zoc/settings.json` of its own.
    disk.set("workspace", {});
    bridge.settingsScopeSet.mockClear();

    expect(await app.reloadWorkspaceScope()).toBe(true);

    // Boot's rule is the opposite one — a cache-only scope migrates *up* to disk — and applying it
    // here would both write the previous project's overrides into this project and leave the user
    // scope permanently overridden by a project the user has closed.
    expect(bridge.settingsScopeSet).not.toHaveBeenCalled();
    expect(app.effectiveSource("agent.autonomy")).toBe("default");

    // A project that does have overrides gets them, and they win over the user scope again.
    app.setSetting("user", "agent.autonomy", "Low");
    disk.set("workspace", { "agent.autonomy": "Medium" });
    expect(await app.reloadWorkspaceScope()).toBe(true);
    expect(app.getSetting("agent.autonomy")).toBe("Medium");
  });
});
