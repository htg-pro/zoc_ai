import { afterEach, expect, it, vi } from "vitest";
import { loadTree, readTree, refreshTree, resetTree, toggleFolder } from "../tree-store";

afterEach(() => {
  resetTree();
  vi.unstubAllGlobals();
});

it("uses the browser gateway's depth limit and preserves rows after a failed refresh", async () => {
  const folder = { kind: "dir", name: "src", path: "/fixture/src", children: [] };
  const fetch = vi
    .fn()
    .mockResolvedValueOnce(Response.json([folder]))
    .mockResolvedValueOnce(new Response(null, { status: 503 }))
    .mockResolvedValueOnce(Response.json([]));
  vi.stubGlobal("fetch", fetch);

  await loadTree("/fixture");
  expect(fetch).toHaveBeenCalledWith("/api/fs/list?path=%2Ffixture&depth=6");
  toggleFolder(folder.path);
  await refreshTree();
  expect(readTree()).toMatchObject({
    nodes: [folder],
    expanded: { [folder.path]: true },
    error: "Could not list the workspace files.",
  });

  await refreshTree();
  expect(readTree()).toMatchObject({ root: "/fixture", loading: false, error: null, nodes: [] });
});
