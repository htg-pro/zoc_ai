import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/tauri-bridge", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/tauri-bridge")>()),
  isTauri: () => true,
  gitLog: vi.fn(async () => []),
  pickDirectory: vi.fn(async () => "/new"),
  setWorkspaceRoot: vi.fn(async () => true),
}));
vi.mock("@/lib/settings", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/settings")>()),
  flushSettings: vi.fn(async () => undefined),
  reloadWorkspaceScope: vi.fn(async () => true),
}));

const { chooseWorkspace } = await import("@/screens/working-page-actions");
const { patchWorkingPage, readWorkingPage, resetWorkingPage } =
  await import("@/screens/working-page-store");
const { resetAgentChat } = await import("@/screens/agent-chat-store");

afterEach(() => {
  resetWorkingPage();
  resetAgentChat();
});

describe("workspace conversation scope", () => {
  it("clears both identifiers so a new workspace cannot inherit the previous conversation", async () => {
    patchWorkingPage({
      workspaceRoot: "/old",
      startedRunId: "old-run",
      startedSessionId: "old-session",
    });
    await chooseWorkspace();
    expect(readWorkingPage()).toMatchObject({
      workspaceRoot: "/new",
      startedRunId: null,
      startedSessionId: null,
    });
  });
});
