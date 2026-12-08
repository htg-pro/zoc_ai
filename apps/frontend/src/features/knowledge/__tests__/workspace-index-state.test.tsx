import { act, renderHook, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { WorkspaceIndexProgress } from "@zoc-studio/shared-types";

const mocks = vi.hoisted(() => ({ status: vi.fn(), subscribe: vi.fn() }));
vi.mock("@/lib/workspace-services-client", () => ({
  getWorkspaceServicesClient: async () => ({ indexStatus: mocks.status }),
}));
vi.mock("@/lib/index-progress", () => ({ subscribeWorkspaceIndexProgress: mocks.subscribe }));
import { useWorkspaceIndexState } from "../workspace-index-state";

const frame: WorkspaceIndexProgress = {
  type: "index.progress",
  sessionId: "s1",
  processedFiles: 2,
  totalFiles: 10,
  indexedFiles: 2,
  tokenCount: 100,
};
beforeEach(() => {
  vi.clearAllMocks();
  mocks.status.mockImplementation(async () => ({
    workspace_root: "/one",
    file_count: 2,
    chunk_count: 3,
    watching: false,
  }));
});
describe("session-scoped index state", () => {
  it("ignores other session events, clears old progress, and closes late subscriptions", async () => {
    const callbacks: ((frame: WorkspaceIndexProgress) => void)[] = [];
    const stops = [vi.fn(), vi.fn()];
    mocks.subscribe.mockImplementation(async (callback) => {
      callbacks.push(callback);
      return stops[callbacks.length - 1];
    });
    const view = renderHook(({ id, root }) => useWorkspaceIndexState(id, root), {
      initialProps: { id: "s1", root: "/one" },
    });
    await waitFor(() => expect(callbacks).toHaveLength(1));
    act(() => {
      callbacks[0]?.({ ...frame, sessionId: "other" });
    });
    expect(view.result.current.progress).toBeNull();
    act(() => {
      callbacks[0]?.(frame);
    });
    expect(view.result.current.progress?.processedFiles).toBe(2);
    mocks.status.mockResolvedValue({
      workspace_root: "/two",
      file_count: 4,
      chunk_count: 5,
      watching: true,
    });
    view.rerender({ id: "s2", root: "/two" });
    expect(view.result.current.progress).toBeNull();
    await waitFor(() => expect(callbacks).toHaveLength(2));
    act(() => {
      callbacks[0]?.(frame);
    });
    expect(view.result.current.progress).toBeNull();
    expect(stops[0]).toHaveBeenCalledTimes(1);
  });
  it("exposes status failures instead of implying an empty healthy index", async () => {
    mocks.status.mockRejectedValue(new Error("Index unavailable."));
    mocks.subscribe.mockResolvedValue(vi.fn());
    const view = renderHook(() => useWorkspaceIndexState("s1", "/one"));
    await waitFor(() => expect(view.result.current.error).toBe("Index unavailable."));
    expect(view.result.current.status).toBeNull();
  });
});
// Feature: ui-rebuild UR12 — index state refreshes across workspace changes.
