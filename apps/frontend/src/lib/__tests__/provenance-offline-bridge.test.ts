import { beforeEach, describe, expect, it, vi } from "vitest";

const tauri = vi.hoisted(() => ({
  invoke: vi.fn(),
  listen: vi.fn(),
}));

vi.mock("@tauri-apps/api/core", () => ({ invoke: tauri.invoke }));
vi.mock("@tauri-apps/api/event", () => ({ listen: tauri.listen }));

beforeEach(() => {
  tauri.invoke.mockReset();
  tauri.listen.mockReset();
});

describe("ui-rebuild UR7/UR8 Desktop_Core bridge contracts", () => {
  it("queries provenance with Rust's line-range field names", async () => {
    const bridge = await import("../tauri-bridge");
    tauri.invoke.mockResolvedValueOnce([]);

    await bridge.provenanceQuery({ path: "src/a.ts", startLine: 4, endLine: 12 });

    expect(tauri.invoke).toHaveBeenCalledWith("provenance_query", {
      query: { path: "src/a.ts", start_line: 4, end_line: 12 },
    });
  });

  it("propagates a query failure instead of answering with no records (UR7.5)", async () => {
    const bridge = await import("../tauri-bridge");
    tauri.invoke.mockRejectedValueOnce(new Error("no workspace is open"));

    // A `[]` here would render "the ledger could not be read" as "no Run wrote this
    // line", which is the one thing a provenance surface must not say.
    await expect(bridge.provenanceQuery({ path: "src/a.ts" })).rejects.toThrow(
      "no workspace is open",
    );
  });

  it("exports a path or the workspace and requests a trailer without applying it", async () => {
    const bridge = await import("../tauri-bridge");
    tauri.invoke
      .mockResolvedValueOnce({ path: "/w/.zoc/report.md", records: 1 })
      .mockResolvedValueOnce({ path: "/w/.zoc/report-all.md", records: 4 })
      .mockResolvedValueOnce({ trailer: "Zoc-Run: run_7" });

    await bridge.provenanceExport({ path: "src/a.ts" });
    await bridge.provenanceExport();
    await bridge.provenanceCommitTrailer("run_7");

    expect(tauri.invoke).toHaveBeenNthCalledWith(1, "provenance_export", {
      args: { path: "src/a.ts" },
    });
    expect(tauri.invoke).toHaveBeenNthCalledWith(2, "provenance_export", { args: {} });
    expect(tauri.invoke).toHaveBeenNthCalledWith(3, "provenance_commit_trailer", {
      run_id: "run_7",
    });
  });

  it("reads and changes the effective offline policy", async () => {
    const bridge = await import("../tauri-bridge");
    const status = {
      enabled: true,
      enforced_by_env: false,
      allow_list: ["127.0.0.1"],
      blocked_categories: ["cloud providers"],
    };
    tauri.invoke.mockResolvedValueOnce(status).mockResolvedValueOnce(status);

    await expect(bridge.offlineStatus()).resolves.toEqual(status);
    await expect(bridge.offlineSet(true)).resolves.toEqual(status);

    expect(tauri.invoke).toHaveBeenNthCalledWith(1, "offline_status", undefined);
    expect(tauri.invoke).toHaveBeenNthCalledWith(2, "offline_set", { enabled: true });
  });

  it("routes updater and renderer URLs through Desktop_Core instead of the updater plugin", async () => {
    const bridge = await import("../tauri-bridge");
    const update = {
      checkId: "selected-check",
      version: "1.2.3",
      currentVersion: "1.2.2",
      notes: "Fixed things",
      date: null,
    };
    tauri.invoke
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValueOnce(update)
      .mockResolvedValueOnce(undefined)
      .mockResolvedValueOnce(undefined);

    await expect(bridge.networkCheck("https://example.com/a")).resolves.toBe(true);
    await expect(bridge.networkCheck("https://example.com/b")).resolves.toBe(false);
    await expect(bridge.updaterCheck()).resolves.toEqual(update);
    await expect(bridge.updaterInstall("selected-check")).resolves.toBeUndefined();
    await expect(bridge.updaterAcknowledgeRecovery("interrupted-attempt")).resolves.toBeUndefined();

    expect(tauri.invoke).toHaveBeenNthCalledWith(1, "network_check", {
      url: "https://example.com/a",
    });
    expect(tauri.invoke).toHaveBeenNthCalledWith(2, "network_check", {
      url: "https://example.com/b",
    });
    expect(tauri.invoke).toHaveBeenNthCalledWith(3, "updater_check", undefined);
    expect(tauri.invoke).toHaveBeenNthCalledWith(4, "updater_install", { checkId: "selected-check" });
    expect(tauri.invoke).toHaveBeenNthCalledWith(5, "updater_acknowledge_recovery", { id: "interrupted-attempt" });
  });
});
