/**
 * The Session's background model, end to end through the panel — ui-rebuild UR10.4, task 11.9.
 *
 * Feature: zoc-agent-chat-rebuild, ui-rebuild task 11.9 (UR10.4, UR10.2).
 *
 * The pieces have their own guards: `pinnableModels` decides which rows the policy could honour,
 * `routeTask` decides whether to honour one, and `run-routes.test.ts` asserts the route carries a pin
 * to the planner. What none of them can see is the wiring between — whether the menu's choice reaches
 * `POST /v1/runs` at all, and whether it arrives under the provider id the runtime resolves.
 *
 * So this drives the real transport, the way `worktree-isolation.test.tsx` does: `fetch` is stubbed
 * with one JSON answer for the run and a terminal lifecycle for the stream, and every posted body is
 * captured. The pin is held by a wrapper rather than by the panel, because that is where it lives in
 * the app — `ChatPanelHost` reads `useApp.modelPins` so that Source_Control's commit-message button
 * and this menu cannot give one Session two different answers.
 *
 * The negative tests are the ones with teeth. A panel that sent the selection as its own pin would
 * pass the positive test and would stop the policy ever looking for the cheaper model UR10.2 exists
 * to find.
 */

import { useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, waitFor } from "@testing-library/react";

import { ChatPanel, type ChatPanelProps } from "@/features/chat/ChatPanel";
import type { ModelPin } from "@/features/chat/header/ChatMenu";
import type { ModelChoice } from "@/features/chat/header/model-catalogue";
import type { SecretStatus } from "@/lib/secure-store";
import { LOCAL_PROVIDER_WIRE_ID } from "@/lib/providers";
import { resetChatSurface } from "./transcript-harness";

const BASE = "http://127.0.0.1:41000";

vi.mock("@/lib/runtime-endpoint", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/runtime-endpoint")>();
  return {
    ...actual,
    resolveRuntimeEndpoint: vi.fn(() =>
      Promise.resolve({ port: 41_000, token: "launch-token-0123456789abcdef", baseUrl: BASE }),
    ),
  };
});

const cloud = (id: string, label: string, hasKey: boolean): ModelChoice => ({
  provider: "anthropic",
  providerLabel: "Anthropic",
  modelId: id,
  label,
  requiresKey: true,
  hasKey,
  local: false,
  contextLimit: 200_000,
});

/** The reasoning selection: the expensive one, which is the case a pin exists to correct. */
const OPUS = cloud("claude-opus-5", "Opus 5", true);
const HAIKU = cloud("claude-haiku-4-5", "Haiku 4.5", true);
/** Keyless, so submission would fail at the provider — `pinnableModels` drops it. */
const KEYLESS: ModelChoice = {
  provider: "openai",
  providerLabel: "OpenAI",
  modelId: "gpt-4o-mini",
  label: "GPT-4o mini",
  requiresKey: true,
  hasKey: false,
  local: false,
  contextLimit: 128_000,
};
const LOCAL: ModelChoice = {
  provider: "llamacpp",
  providerLabel: "Local (llama.cpp)",
  modelId: "qwen3-8b",
  label: "Qwen3 8B",
  requiresKey: false,
  hasKey: true,
  local: true,
  contextLimit: 32_768,
};

const SECRETS: SecretStatus = { backend: "keychain", degraded: false, reason: null };

const COMPLETED = `id: 1\ndata: ${JSON.stringify({
  type: "data-zoc-run",
  id: "run_pin",
  data: {
    type: "run-lifecycle",
    seq: 1,
    runId: "run_pin",
    messageId: "msg_pin",
    ts: "2026-08-17T00:00:00.000Z",
    agentName: null,
    state: "completed",
  },
})}\n\n`;

/** Every `POST /v1/runs` body the panel sent, parsed. */
let posted: Record<string, unknown>[];

function stubFetch(): void {
  posted = [];
  vi.stubGlobal(
    "fetch",
    vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/v1/runs")) {
        posted.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
        return Promise.resolve(
          new Response(JSON.stringify({ runId: "run_pin", streamUrl: "/v1/runs/run_pin/stream" }), {
            status: 200,
            headers: { "content-type": "application/json" },
          }),
        );
      }
      return Promise.resolve(
        new Response(COMPLETED, { status: 200, headers: { "content-type": "text/event-stream" } }),
      );
    }),
  );
}

/**
 * The panel with the pin held above it, which is where `ChatPanelHost` holds it.
 *
 * Panel state would be the smaller fixture and the wrong one: the pin is read by a second surface,
 * so a controlled prop is the contract under test.
 */
function PinnedPanel({ selectedModel }: { selectedModel: ModelChoice }) {
  const [pinnedModel, setPinnedModel] = useState<ModelPin | null>(null);
  const props: ChatPanelProps = {
    sessionId: "session-pin",
    sessionTitle: "A session",
    sessions: [],
    workspaceRoot: "/home/dev/archivezip",
    models: [OPUS, HAIKU, KEYLESS, LOCAL],
    selectedModel,
    onSelectModel: vi.fn(),
    permissionMode: "ask",
    onPermissionModeChange: vi.fn(),
    onSelectSession: vi.fn(),
    secretStatus: SECRETS,
    pinnedModel,
    onPinModelChange: setPinnedModel,
  };
  return <ChatPanel {...props} />;
}

const query = (selector: string): HTMLElement | null =>
  document.querySelector<HTMLElement>(selector);

function requireElement(selector: string): HTMLElement {
  const element = query(selector);
  if (element === null) throw new Error(`Nothing matched ${selector}.`);
  return element;
}

/** Open the overflow menu. Radix's trigger acts on pointerdown, not on click. */
function openMenu(): void {
  fireEvent.pointerDown(requireElement("[data-zoc-chat-menu]"), { button: 0 });
}

/** Open the submenu and wait for its rows. A `SubTrigger` opens on click as well as on hover. */
async function openPins(): Promise<void> {
  openMenu();
  await waitFor(() => {
    expect(query('[data-zoc-menu-action="pin-model"]')).not.toBeNull();
  });
  fireEvent.click(requireElement('[data-zoc-menu-action="pin-model"]'));
  await waitFor(() => {
    expect(query("[data-zoc-chat-menu-pins]")).not.toBeNull();
  });
}

/** Choose one row of the submenu by the model it names, or `automatic`. */
async function pick(value: string): Promise<void> {
  await openPins();
  fireEvent.click(requireElement(`[data-zoc-menu-pin="${value}"]`));
  await waitFor(() => {
    expect(query("[data-zoc-chat-menu-pins]")).toBeNull();
  });
}

function send(text: string): void {
  fireEvent.change(requireElement("[data-zoc-composer-input]"), { target: { value: text } });
  fireEvent.click(requireElement("[data-zoc-send]"));
}

/** The submission's pin, as the runtime will read it. */
const sentPin = (index = 0): unknown =>
  (posted[index]?.pins as { summarisation?: unknown } | undefined)?.summarisation;

beforeEach(() => {
  resetChatSurface();
  stubFetch();
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("Feature: zoc-agent-chat-rebuild, task 11.9: a pinned model reaches the runtime (UR10.4)", () => {
  it("carries the pinned model as the Run's summarisation choice", async () => {
    render(<PinnedPanel selectedModel={OPUS} />);
    await pick("claude-haiku-4-5");

    send("refactor the store");
    await waitFor(() => {
      expect(posted).toHaveLength(1);
    });
    expect(sentPin()).toEqual({ provider: "anthropic", modelId: "claude-haiku-4-5" });
    // `modelRef` is untouched: the pin corrects the policy's *auxiliary* pick, and a pin that moved
    // the reasoning model would silently answer the user in a model they did not choose.
    expect(posted[0]?.modelRef).toEqual({ provider: "anthropic", modelId: "claude-opus-5" });
  });

  it("sends no pins field at all when the menu was never touched", async () => {
    render(<PinnedPanel selectedModel={OPUS} />);
    send("explain the store");
    await waitFor(() => {
      expect(posted).toHaveLength(1);
    });
    // Absent rather than an echo of the selection: a pin the user never set reads to `routeTask` as
    // a correction, and it stops looking for the cheaper model UR10.2 asks it to find.
    expect(posted[0]).not.toHaveProperty("pins");
  });

  it("returns to Automatic, which sends nothing again", async () => {
    render(<PinnedPanel selectedModel={OPUS} />);
    await pick("claude-haiku-4-5");
    await pick("automatic");

    send("and again");
    await waitFor(() => {
      expect(posted).toHaveLength(1);
    });
    expect(posted[0]).not.toHaveProperty("pins");
  });

  it("translates a local pin to the provider id the runtime resolves", async () => {
    render(<PinnedPanel selectedModel={OPUS} />);
    await pick("qwen3-8b");

    send("summarise locally");
    await waitFor(() => {
      expect(posted).toHaveLength(1);
    });
    // `llamacpp` in the renderer, `local-llamacpp` on the wire. Untranslated is not a fallback to
    // the policy: the runtime cannot resolve it, and the summary fails with nothing to report to.
    expect(sentPin()).toEqual({ provider: LOCAL_PROVIDER_WIRE_ID, modelId: "qwen3-8b" });
  });
});

describe("Feature: zoc-agent-chat-rebuild, task 11.9: the menu offers only pins the policy could honour", () => {
  it("omits a cloud model with no key, the same gate submission uses", async () => {
    render(<PinnedPanel selectedModel={OPUS} />);
    await openPins();
    expect(query('[data-zoc-menu-pin="claude-haiku-4-5"]')).not.toBeNull();
    // Keyless: the auxiliary call would fail at the provider, and nothing is watching for it.
    expect(query('[data-zoc-menu-pin="gpt-4o-mini"]')).toBeNull();
  });

  it("offers a local Session local models only, because a cloud pin would widen egress", async () => {
    render(<PinnedPanel selectedModel={LOCAL} />);
    await openPins();
    expect(query('[data-zoc-menu-pin="qwen3-8b"]')).not.toBeNull();
    // `routeTask` refuses a pin that sends a local Session's work to a cloud provider, so offering
    // one here is offering a choice the runtime would drop.
    expect(query('[data-zoc-menu-pin="claude-opus-5"]')).toBeNull();
    expect(query('[data-zoc-menu-pin="claude-haiku-4-5"]')).toBeNull();
    // Automatic stays: it is the way back, not a model.
    expect(query('[data-zoc-menu-pin="automatic"]')).not.toBeNull();
  });

  it("offers no pin to a viewer (R1.4)", async () => {
    render(
      <ChatPanel
        sessionId="session-pin"
        sessionTitle="A session"
        sessions={[]}
        workspaceRoot="/home/dev/archivezip"
        models={[OPUS, HAIKU]}
        selectedModel={OPUS}
        onSelectModel={vi.fn()}
        permissionMode="ask"
        onPermissionModeChange={vi.fn()}
        onSelectSession={vi.fn()}
        secretStatus={SECRETS}
        readOnly
        pinnedModel={null}
        onPinModelChange={vi.fn()}
      />,
    );
    openMenu();
    await waitFor(() => {
      expect(query("[data-zoc-chat-menu-panel]")).not.toBeNull();
    });
    // Absent rather than disabled, which is how the panel gates every control that would change
    // someone else's Session.
    expect(query('[data-zoc-menu-action="pin-model"]')).toBeNull();
  });
});
