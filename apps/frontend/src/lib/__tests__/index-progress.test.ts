import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const resolveWorkspaceServicesEndpoint = vi.hoisted(() => vi.fn());

vi.mock("@/lib/workspace-services-endpoint", () => ({ resolveWorkspaceServicesEndpoint }));

import {
  parseIndexProgress,
  subscribeWorkspaceIndexProgress,
  type IndexProgressSocket,
} from "@/lib/index-progress";

class FakeSocket implements IndexProgressSocket {
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: (() => void) | null = null;
  close = vi.fn();
}

beforeEach(() => {
  resolveWorkspaceServicesEndpoint.mockReset();
  resolveWorkspaceServicesEndpoint.mockResolvedValue({
    port: 9999,
    baseUrl: "http://127.0.0.1:9999",
  });
});
afterEach(() => vi.useRealTimers());

describe("workspace index progress websocket", () => {
  it("connects to the canonical route, validates frames, and closes cleanly", async () => {
    const socket = new FakeSocket();
    const factory = vi.fn(() => socket);
    const onProgress = vi.fn();
    const unsubscribe = await subscribeWorkspaceIndexProgress(onProgress, factory);

    expect(factory).toHaveBeenCalledWith("ws://127.0.0.1:9999/v1/workspace/index-progress");
    socket.onmessage?.({
      data: JSON.stringify({
        type: "index.progress",
        sessionId: "s1",
        processedFiles: 4,
        totalFiles: 10,
        indexedFiles: 4,
        tokenCount: 200,
      }),
    });
    socket.onmessage?.({ data: "not json" });

    expect(onProgress).toHaveBeenCalledTimes(1);
    expect(onProgress).toHaveBeenCalledWith(
      expect.objectContaining({ processedFiles: 4, totalFiles: 10 }),
    );

    unsubscribe();
    expect(socket.close).toHaveBeenCalledTimes(1);
  });

  it("rejects incomplete or unknown frames", () => {
    expect(parseIndexProgress('{"type":"other"}')).toBeNull();
    expect(
      parseIndexProgress(
        JSON.stringify({
          type: "index.progress",
          sessionId: "s1",
          processedFiles: -1,
          totalFiles: 10,
          indexedFiles: 0,
          tokenCount: 0,
        }),
      ),
    ).toBeNull();
  });

  it("ignores an old socket after reconnect and every event after disposal", async () => {
    vi.useFakeTimers();
    const old = new FakeSocket();
    const next = new FakeSocket();
    const onProgress = vi.fn();
    const onStatus = vi.fn();
    const stop = await subscribeWorkspaceIndexProgress(
      onProgress,
      vi.fn().mockReturnValueOnce(old).mockReturnValueOnce(next),
      onStatus,
    );
    old.onclose?.();
    await vi.advanceTimersByTimeAsync(500);
    const frame = {
      data: JSON.stringify({
        type: "index.completed",
        sessionId: "s1",
        processedFiles: 1,
        totalFiles: 1,
        indexedFiles: 1,
        tokenCount: 10,
      }),
    };
    old.onmessage?.(frame);
    old.onopen?.();
    expect(onProgress).not.toHaveBeenCalled();
    next.onopen?.();
    next.onmessage?.(frame);
    expect(onProgress).toHaveBeenCalledTimes(1);
    expect(onStatus).toHaveBeenLastCalledWith("connected");
    stop();
    next.onmessage?.(frame);
    next.onopen?.();
    next.onclose?.();
    await vi.advanceTimersByTimeAsync(5000);
    expect(onProgress).toHaveBeenCalledTimes(1);
    expect(next.close).toHaveBeenCalledTimes(1);
  });
});
// Feature: ui-rebuild UR12 — index progress rejects stale and disposed transports.
