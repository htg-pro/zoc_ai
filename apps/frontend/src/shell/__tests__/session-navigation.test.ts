import { beforeEach, describe, expect, it, vi } from "vitest";

const goToConversation = vi.fn();
const rows: {
  id: string;
  title: string;
  runState: string;
  kind?: "session" | "legacy-run";
}[] = [{ id: "run-1", title: "Fix tests", runState: "merged" }];
vi.mock("@/screens/nav", () => ({ goToConversation }));
vi.mock("@/shell/sessions-store", () => ({ readSessions: () => ({ sessions: rows }) }));
const { openSidebarSession } = await import("@/shell/session-navigation");

beforeEach(() => {
  vi.clearAllMocks();
  delete rows[0]!.kind;
});

describe("sidebar run navigation", () => {
  it("restores a durable session through its session identity", () => {
    rows[0]!.kind = "session";
    rows[0]!.runState = "running";
    openSidebarSession("run-1");
    expect(goToConversation).toHaveBeenCalledWith({ sessionId: "run-1", runId: null, title: "Fix tests" });
  });
  it.each(["merged", "failed", "cancelled"])("reconstructs a %s run from its diary", (state) => {
    rows[0]!.runState = state;
    openSidebarSession("run-1");
    expect(goToConversation).toHaveBeenCalledWith({ sessionId: null, runId: "run-1", title: "Fix tests", live: false });
  });
  it.each(["running", "review"])("subscribes to a %s run", (state) => {
    rows[0]!.runState = state;
    openSidebarSession("run-1");
    expect(goToConversation).toHaveBeenCalledWith({ sessionId: null, runId: "run-1", title: "Fix tests", live: true });
  });
});
