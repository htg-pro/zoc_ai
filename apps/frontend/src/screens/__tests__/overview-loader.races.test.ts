import { beforeEach, describe, expect, it, vi } from "vitest";

const seams = vi.hoisted(() => ({
  client: vi.fn(),
  publishOverview: vi.fn(),
  llamacppStatus: vi.fn(async () => null),
  fetchMcpServers: vi.fn(async () => []),
}));
vi.mock("@/lib/workspace-services-client", () => ({ getWorkspaceServicesClient: seams.client }));
vi.mock("@/lib/tauri-bridge", () => ({ llamacppStatus: seams.llamacppStatus }));
vi.mock("@/lib/mcp-client", () => ({
  fetchMcpServers: seams.fetchMcpServers,
  MCP_BACKGROUND_MAX_AGE_MS: 10_000,
}));
vi.mock("@/screens/overview-store", () => ({ publishOverview: seams.publishOverview }));
const { clearOverview, invalidateOverview, loadOverview, MISSING } =
  await import("@/screens/overview-loader");

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function client() {
  return {
    listSessions: vi.fn(async () => [] as unknown[]),
    agentRuns: vi.fn(async () => []),
    getProjectRules: vi.fn(async () => ({ sources: [] as unknown[] })),
  };
}

beforeEach(() => {
  invalidateOverview();
  vi.clearAllMocks();
});

describe("Overview read isolation", () => {
  it("never publishes late sessions from the previous workspace over the new one", async () => {
    const sessions = deferred<unknown[]>();
    const old = client();
    old.listSessions.mockReturnValueOnce(sessions.promise);
    seams.client.mockResolvedValueOnce(old).mockResolvedValueOnce(client());
    const previous = loadOverview();
    await vi.waitFor(() => expect(old.listSessions).toHaveBeenCalled());
    const latest = await loadOverview();
    sessions.resolve([{ id: "old-session", status: "open", created_at: new Date().toISOString() }]);
    await previous;
    expect(seams.publishOverview).toHaveBeenCalledTimes(1);
    expect(seams.publishOverview).toHaveBeenLastCalledWith(latest);
    expect(latest.stats.find((stat) => stat.id === "sessions")?.value).toBe("0");
  });

  it("clears old rows immediately and discards an old rules read that resolves after the reset", async () => {
    const rules = deferred<{ sources: unknown[] }>();
    const old = client();
    old.listSessions.mockResolvedValueOnce([{ id: "old-session", status: "open" }]);
    old.getProjectRules.mockReturnValueOnce(rules.promise);
    seams.client.mockResolvedValueOnce(old);
    const previous = loadOverview();
    await vi.waitFor(() => expect(old.getProjectRules).toHaveBeenCalled());
    clearOverview();
    const cleared = seams.publishOverview.mock.calls[0]?.[0];
    expect(cleared.runs).toEqual([]);
    expect(cleared.stats.every((stat: { value: string }) => stat.value === MISSING)).toBe(true);
    rules.resolve({ sources: ["old rules"] });
    await previous;
    expect(seams.publishOverview).toHaveBeenCalledTimes(1);
  });
});
