import { afterEach, describe, expect, it, vi } from "vitest";
import { desktopConfigGet, fsDelete, runCheck, setWorkspaceRoot } from "../tauri-bridge";
import { __resetTrustForTests, setTrustWorkspace, setTrust } from "../trust";

afterEach(() => vi.unstubAllGlobals());

describe("browser development workspace bridge", () => {
  it("requires the checker's own workspace trust and passes that root to desktop", async () => {
    const invoke = vi.fn(async (_command: string) => ({
      kind: "ruff",
      code: 0,
      stdout: "",
      stderr: "",
    }));
    vi.stubGlobal("__TAURI_INTERNALS__", { invoke });
    try {
      setTrustWorkspace("/trusted");
      setTrust("trusted");
      await expect(runCheck("ruff", "/restricted")).rejects.toThrow(/Trust this workspace/);
      expect(invoke.mock.calls.map(([command]) => command)).not.toContain("run_check");
      await runCheck("ruff", "/trusted/sub", "/trusted");
      expect(invoke).toHaveBeenCalledWith(
        "run_check",
        {
          kind: "ruff",
          cwd: "/trusted/sub",
          expectedWorkspaceRoot: "/trusted",
        },
        undefined,
      );
    } finally {
      __resetTrustForTests();
    }
  });
  it("hydrates the configured root and accepts only that fixed workspace", async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ root: "/work/project" })));
    vi.stubGlobal("fetch", fetchMock);
    expect(await desktopConfigGet()).toEqual({
      workspace_root: "/work/project",
      first_run_done: true,
      telemetry_opt_in: false,
      legacy_imported: false,
    });
    expect(await setWorkspaceRoot("/work/project")).toBe(true);
    expect(await setWorkspaceRoot("/work/another")).toBe(false);
    expect(await setWorkspaceRoot(null)).toBe(false);
    expect(fetchMock).toHaveBeenCalledTimes(4);
    expect(fetchMock).toHaveBeenCalledWith("/api/workspace");
  });

  it("does not invent a workspace when the development gateway is unavailable", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("", { status: 404 })),
    );
    expect((await desktopConfigGet()).workspace_root).toBeNull();
    expect((await desktopConfigGet()).first_run_done).toBe(false);
    expect(await setWorkspaceRoot("/work/project")).toBe(false);
  });

  it("surfaces refused browser deletion instead of claiming success", async () => {
    const fetchMock = vi.fn(async () => new Response("", { status: 403 }));
    vi.stubGlobal("fetch", fetchMock);
    await expect(fsDelete("/work/project/a b.txt")).rejects.toThrow("Failed to delete");
    expect(fetchMock).toHaveBeenCalledWith("/api/fs/delete?path=%2Fwork%2Fproject%2Fa%20b.txt", {
      method: "DELETE",
    });
    fetchMock.mockImplementation(async () => new Response(JSON.stringify({ ok: true })));
    await expect(fsDelete("/work/project/a.txt")).resolves.toBeUndefined();
  });
});
