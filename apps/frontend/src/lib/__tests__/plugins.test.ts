import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  __resetPluginHostForTests,
  activeContributedViews,
  getPluginLogs,
  getPluginPersistenceState,
  getPlugins,
  installPlugin,
  registerPluginCommand,
  reportPluginError,
  reloadSavedPlugins,
  retryPluginPersistence,
  setPluginEnabled,
  uninstallPlugin,
} from "@/lib/plugins";
import { getCommand, getCommands } from "@/lib/commands";

const realLocalStorage = globalThis.localStorage;

function fakeStorage(): Storage {
  const map = new Map<string, string>();
  return {
    getItem: (k: string) => map.get(k) ?? null,
    setItem: (k: string, v: string) => void map.set(k, v),
    removeItem: (k: string) => void map.delete(k),
    clear: () => map.clear(),
    key: (i: number) => Array.from(map.keys())[i] ?? null,
    get length() {
      return map.size;
    },
  } as Storage;
}

const PLUGIN = {
  id: "hello",
  name: "Hello",
  version: "1.0.0",
  contributes: {
    commands: [{ id: "hello.say", title: "Say Hi" }],
    views: [{ id: "hello.view", name: "Hello", location: "sidebar" }],
  },
};

const CODE = "zoc.commands.register('hello.say', () => undefined);";

describe("plugin host", () => {
  beforeEach(() => {
    vi.stubGlobal("localStorage", fakeStorage());
    __resetPluginHostForTests();
  });
  afterAll(() => {
    vi.stubGlobal("localStorage", realLocalStorage);
    __resetPluginHostForTests();
  });

  it("publishes only worker-registered commands while manifest views remain available", () => {
    const errors = installPlugin(PLUGIN, "folder", CODE);
    expect(errors).toEqual([]);
    expect(getPlugins()).toHaveLength(1);
    expect(getCommand("hello.say")).toBeUndefined();
    expect(registerPluginCommand("hello", "hello.say")).toBe(true);
    // "Extension" is the palette's own word for this concept (UR6.9, task 8.6).
    expect(getCommand("hello.say")).toMatchObject({ category: "Extension", icon: "Puzzle" });
    expect(getCommands().some((c) => c.id === "hello.say")).toBe(true);
    expect(activeContributedViews()).toEqual([
      expect.objectContaining({ id: "hello.view", name: "Hello", pluginId: "hello" }),
    ]);
  });

  it("rejects registrations without worker code or without a manifest declaration", () => {
    installPlugin(PLUGIN);
    expect(registerPluginCommand("hello", "hello.say")).toBe(false);
    expect(getCommand("hello.say")).toBeUndefined();

    installPlugin(PLUGIN, "folder", CODE);
    expect(registerPluginCommand("hello", "other.command")).toBe(false);
    expect(getCommand("other.command")).toBeUndefined();
  });

  it("disabling revokes worker commands and re-enable requires re-registration", () => {
    installPlugin(PLUGIN, "folder", CODE);
    registerPluginCommand("hello", "hello.say");
    expect(getCommand("hello.say")).toBeDefined();
    setPluginEnabled("hello", false);
    expect(getCommand("hello.say")).toBeUndefined();
    expect(activeContributedViews()).toEqual([]);
    setPluginEnabled("hello", true);
    expect(getCommand("hello.say")).toBeUndefined();
    expect(registerPluginCommand("hello", "hello.say")).toBe(true);
    expect(getCommand("hello.say")).toBeDefined();
  });

  it("isolates a bad manifest: logs an error, leaves others intact", () => {
    installPlugin(PLUGIN, "folder", CODE);
    registerPluginCommand("hello", "hello.say");
    const errors = installPlugin({ name: "broken" }); // no id/version
    expect(errors.length).toBeGreaterThan(0);
    expect(getPlugins()).toHaveLength(1); // the good one survives
    expect(getCommand("hello.say")).toBeDefined();
    expect(getPluginLogs().some((l) => l.level === "error")).toBe(true);
  });

  it("reportPluginError disables contributions but keeps the plugin visible", () => {
    installPlugin(PLUGIN, "folder", CODE);
    registerPluginCommand("hello", "hello.say");
    expect(getCommand("hello.say")).toBeDefined();
    reportPluginError("hello", "activation threw");
    const p = getPlugins().find((x) => x.manifest.id === "hello");
    expect(p?.errored).toBe(true);
    expect(getCommand("hello.say")).toBeUndefined(); // contributions dropped
    expect(getPluginLogs().some((l) => l.message.includes("activation threw"))).toBe(true);
  });

  it("uninstall removes the plugin and its contributions", () => {
    installPlugin(PLUGIN);
    uninstallPlugin("hello");
    expect(getPlugins()).toHaveLength(0);
    expect(getCommand("hello.say")).toBeUndefined();
  });

  it("persists installs and re-hydrates after a reset", () => {
    installPlugin(PLUGIN);
    setPluginEnabled("hello", false);
    // Simulate a reload: drop in-memory state, keep localStorage.
    __resetPluginHostForTests();
    const plugins = getPlugins();
    expect(plugins).toHaveLength(1);
    expect(plugins[0].enabled).toBe(false); // disabled state survived
  });

  it("updating an installed id preserves enabled state", () => {
    installPlugin(PLUGIN);
    setPluginEnabled("hello", false);
    installPlugin({ ...PLUGIN, version: "2.0.0" });
    const p = getPlugins().find((x) => x.manifest.id === "hello");
    expect(p?.manifest.version).toBe("2.0.0");
    expect(p?.enabled).toBe(false);
  });

  it("reports failed saves and retries the current disabled setting without restarting a worker", () => {
    installPlugin(PLUGIN, "folder", CODE);
    registerPluginCommand("hello", "hello.say");
    const saved = localStorage.getItem("zoc.plugins");
    const write = vi.spyOn(localStorage, "setItem").mockImplementation(() => {
      throw new Error("Quota exceeded");
    });
    setPluginEnabled("hello", false);
    expect(getPlugins()[0].enabled).toBe(false);
    expect(getCommand("hello.say")).toBeUndefined();
    expect(localStorage.getItem("zoc.plugins")).toBe(saved);
    expect(getPluginPersistenceState()).toMatchObject({ phase: "save_failed", unsaved: true });
    write.mockRestore();
    retryPluginPersistence();
    expect(getPluginPersistenceState().phase).toBe("ready");
    __resetPluginHostForTests();
    expect(getPlugins()[0].enabled).toBe(false);
  });

  it.each([
    "{torn",
    "null",
    JSON.stringify([
      {
        manifest: PLUGIN,
        enabled: true,
        source: "zip",
        schemaVersion: 2,
        futureState: { keep: true },
      },
    ]),
    JSON.stringify([{ manifest: PLUGIN, enabled: true, source: "unknown" }]),
    JSON.stringify([{ manifest: PLUGIN, enabled: true, source: "zip", code: {} }]),
    JSON.stringify([
      { manifest: PLUGIN, enabled: true, source: "zip" },
      { manifest: PLUGIN, enabled: true, source: "zip" },
    ]),
    JSON.stringify([
      { manifest: PLUGIN, enabled: true, source: "zip", code: CODE },
      { manifest: {} },
    ]),
    JSON.stringify([
      {
        manifest: {
          ...PLUGIN,
          contributes: { commands: [{ id: "hello.say", title: "Hello" }, { id: "hello.invalid" }] },
        },
        enabled: true,
        source: "zip",
        code: CODE,
      },
    ]),
  ])("preserves unreadable records and refuses replacement or partial activation: %s", (raw) => {
    localStorage.setItem("zoc.plugins", raw);
    expect(getPlugins()).toEqual([]);
    expect(getPluginPersistenceState().phase).toBe("load_failed");
    expect(installPlugin(PLUGIN, "zip", CODE)).not.toEqual([]);
    expect(localStorage.getItem("zoc.plugins")).toBe(raw);
    localStorage.setItem(
      "zoc.plugins",
      JSON.stringify([{ manifest: PLUGIN, enabled: false, source: "zip" }]),
    );
    retryPluginPersistence();
    expect(getPluginPersistenceState().phase).toBe("ready");
    expect(getPlugins()[0].enabled).toBe(false);
  });

  it("preserves another window's changes until explicit reload and revokes old handlers", () => {
    installPlugin(PLUGIN, "zip", CODE);
    registerPluginCommand("hello", "hello.say");
    const foreign = JSON.stringify([
      { manifest: { ...PLUGIN, version: "2.0.0" }, enabled: true, source: "zip", code: CODE },
    ]);
    const previousRevision = getPlugins()[0].revision;
    localStorage.setItem("zoc.plugins", foreign);
    setPluginEnabled("hello", false);
    expect(getPluginPersistenceState().phase).toBe("conflict");
    retryPluginPersistence();
    expect(installPlugin(PLUGIN)).not.toEqual([]);
    expect(localStorage.getItem("zoc.plugins")).toBe(foreign);
    reloadSavedPlugins();
    expect(getPlugins()[0].manifest.version).toBe("2.0.0");
    expect(getPlugins()[0].enabled).toBe(true);
    expect(getPlugins()[0].revision).toBeGreaterThan(previousRevision);
    expect(getCommand("hello.say")).toBeUndefined();
    expect(getPluginPersistenceState().phase).toBe("ready");
  });

  it("reports inaccessible browser storage without erasing saved extensions", () => {
    const read = vi.spyOn(localStorage, "getItem").mockImplementation(() => {
      throw new Error("Access denied");
    });
    expect(getPlugins()).toEqual([]);
    expect(getPluginPersistenceState().reason).toContain("original records were preserved");
    read.mockRestore();
    retryPluginPersistence();
    expect(getPluginPersistenceState().phase).toBe("ready");
  });
  it("refuses partial manifest validation without replacing the prior installed code", () => {
    installPlugin(PLUGIN, "zip", CODE);
    const saved = localStorage.getItem("zoc.plugins");
    expect(
      installPlugin(
        {
          ...PLUGIN,
          contributes: { commands: [{ id: "hello.say", title: "Hello" }, { id: "hello.invalid" }] },
        },
        "zip",
        "changed-code",
      ),
    ).not.toEqual([]);
    expect(getPlugins()[0].code).toBe(CODE);
    expect(localStorage.getItem("zoc.plugins")).toBe(saved);
  });
  it("never publishes another extension under an already-owned command identity", () => {
    installPlugin(PLUGIN, "zip", CODE);
    installPlugin(
      {
        ...PLUGIN,
        id: "other",
        name: "Other",
        contributes: { commands: [{ id: "hello.say", title: "Other action" }] },
      },
      "zip",
      CODE,
    );
    expect(registerPluginCommand("hello", "hello.say")).toBe(true);
    expect(registerPluginCommand("other", "hello.say")).toBe(false);
    expect(getCommand("hello.say")?.title).toBe("Say Hi");
    expect(getPluginLogs().at(-1)?.message).toContain("already registered by extension hello");
    uninstallPlugin("hello");
    expect(registerPluginCommand("other", "hello.say")).toBe(true);
    expect(getCommand("hello.say")?.title).toBe("Other action");
  });
  it("retains inert author metadata in supported saved manifests during preference changes", () => {
    const original = { ...PLUGIN, authorMetadata: { notes: ["retain original metadata"] } };
    localStorage.setItem(
      "zoc.plugins",
      JSON.stringify([{ manifest: original, enabled: true, source: "zip", code: CODE }]),
    );
    expect(getPlugins()).toHaveLength(1);
    setPluginEnabled("hello", false);
    expect(JSON.parse(localStorage.getItem("zoc.plugins")!)[0].manifest).toEqual(original);
  });
  it.each([
    { tasks: [{ id: "broken-task" }] },
    { snippets: [{ language: "ts", name: "broken", prefix: "broken", body: 4 }] },
    { themes: [{ id: "theme", label: "Theme", type: ["dark"] }] },
    { languages: [{ id: "lang", extensions: [".lang", 4] }] },
    { commands: { id: "ignored", title: "Ignored" } },
    { unknownFuturePoint: [{ id: "future" }] },
    {
      commands: [
        { id: "hello.say", title: "First" },
        { id: "hello.say", title: "Second" },
      ],
    },
  ])(
    "refuses malformed or unsupported contribution points without partial activation: %j",
    (contributes) => {
      const bad = {
        ...PLUGIN,
        contributes: { commands: [{ id: "hello.say", title: "Hello" }], ...contributes },
      };
      expect(installPlugin(bad, "zip", CODE).length).toBeGreaterThan(0);
      expect(getPlugins()).toEqual([]);
      const original = JSON.stringify([
        { manifest: bad, enabled: true, source: "zip", code: CODE },
      ]);
      localStorage.setItem("zoc.plugins", original);
      __resetPluginHostForTests();
      expect(getPlugins()).toEqual([]);
      expect(getPluginPersistenceState().phase).toBe("load_failed");
      expect(installPlugin(bad, "zip", CODE).length).toBeGreaterThan(0);
      expect(localStorage.getItem("zoc.plugins")).toBe(original);
    },
  );
});
