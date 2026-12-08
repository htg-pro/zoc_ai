import { afterEach, describe, expect, it, vi } from "vitest";
import { postAgentRun } from "@/lib/gateway-client";

vi.mock("@/lib/workspace-services-endpoint", () => ({
  resolveWorkspaceServicesEndpoint: async () => ({ baseUrl: "http://127.0.0.1:3001" }),
}));
afterEach(() => vi.unstubAllGlobals());

describe("gateway conversation wire", () => {
  it("sends session identity and prior turns, then preserves the accepted session", async () => {
    const fetch = vi.fn(
      async () =>
        new Response(JSON.stringify({ runId: "r1", sessionId: "s1" }), {
          status: 202,
          headers: { "content-type": "application/json" },
        }),
    );
    vi.stubGlobal("fetch", fetch);
    const history = [
      { role: "user" as const, content: "Remember Mira" },
      { role: "assistant" as const, content: "Remembered." },
    ];
    const result = await postAgentRun({ input: "Name?", mode: "ask", sessionId: "s1", history });
    expect(result).toEqual({ runId: "r1", sessionId: "s1" });
    const [url, init] = fetch.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("http://127.0.0.1:3001/v1/agent/run");
    expect(JSON.parse(init.body as string)).toMatchObject({
      prompt: "Name?",
      sessionId: "s1",
      history,
    });
  });
});
