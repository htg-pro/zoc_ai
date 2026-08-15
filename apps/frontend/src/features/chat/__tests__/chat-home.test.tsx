/**
 * The chat home surface — ui-rebuild UR13.2, UR13.3, UR13.4, UR13.5.
 *
 * Feature: zoc-agent-chat-rebuild, task 22.8 (R13.2, R18.1).
 *
 * The design canvas's `ch-01` makes four claims that a screenshot cannot keep true, so they are
 * asserted here: the greeting states the time of day, every opener says what it will do, the composer
 * does not call the first message a follow-up, and the panel keeps its own measure so the surface
 * reads the same at 350 px and at full window width.
 *
 * The greeting's clock is injected rather than mocked globally: `greetingFor` is pure, and freezing
 * time for the whole module would also freeze the transcript's relative timestamps.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render } from "@testing-library/react";
import type { ChatTransport, UIMessageChunk } from "ai";

import { ChatPanel, type ChatPanelProps } from "@/features/chat/ChatPanel";
import { EmptyState } from "@/features/chat/EmptyState";
import { greetingFor, suggestionsFor } from "@/features/chat/panel-state";
import type { ModelChoice } from "@/features/chat/header/model-catalogue";
import type { SecretStatus } from "@/lib/secure-store";
import type { ZocUIMessage } from "@/features/chat/wire/ui-message";
import { resetChatSurface } from "./transcript-harness";

const LOCAL_MODEL: ModelChoice = {
  provider: "llamacpp",
  providerLabel: "Local (llama.cpp)",
  modelId: "qwen2.5-coder-7b",
  label: "Qwen2.5-Coder 7B",
  requiresKey: false,
  hasKey: true,
  local: true,
  contextLimit: 32_768,
};

const CLOUD_MODEL: ModelChoice = {
  provider: "anthropic",
  providerLabel: "Anthropic",
  modelId: "claude-opus-5",
  label: "Opus 5",
  requiresKey: true,
  hasKey: true,
  local: false,
  contextLimit: 200_000,
};

const HEALTHY_SECRETS: SecretStatus = { backend: "keychain", degraded: false, reason: null };

/** A transport that never opens a Run: the home surface is the state before any submission. */
const INERT_TRANSPORT: ChatTransport<ZocUIMessage> = {
  sendMessages: () => Promise.resolve(new ReadableStream<UIMessageChunk>({ start: () => {} })),
  reconnectToStream: () => Promise.resolve(null),
};

function renderPanel(overrides: Partial<ChatPanelProps> = {}) {
  const props: ChatPanelProps = {
    sessionId: "session-home",
    sessionTitle: "A session",
    sessions: [],
    workspaceRoot: "/home/dev/archivezip",
    models: [LOCAL_MODEL],
    selectedModel: LOCAL_MODEL,
    onSelectModel: vi.fn(),
    permissionMode: "ask",
    onPermissionModeChange: vi.fn(),
    onSelectSession: vi.fn(),
    secretStatus: HEALTHY_SECRETS,
    transport: INERT_TRANSPORT,
    ...overrides,
  };
  return render(<ChatPanel {...props} />);
}

afterEach(() => {
  cleanup();
  resetChatSurface();
});

describe("Feature: zoc-agent-chat-rebuild, task 22.8: the home surface (ui-rebuild UR13.3)", () => {
  it("bands the greeting by the hour, leaving no hour unlabelled", () => {
    const at = (hour: number) => greetingFor(new Date(2026, 7, 11, hour, 30));
    expect(at(0)).toBe("Good morning");
    expect(at(11)).toBe("Good morning");
    // The two boundaries, because an off-by-one here is what makes 12:00 "morning" and 18:00
    // "afternoon" — the exact hours a user is most likely to be looking at the screen.
    expect(at(12)).toBe("Good afternoon");
    expect(at(17)).toBe("Good afternoon");
    expect(at(18)).toBe("Good evening");
    expect(at(23)).toBe("Good evening");
  });

  it("shows the greeting and the workspace, not a product description", () => {
    render(
      <EmptyState
        workspaceRoot="/home/dev/archivezip"
        model={LOCAL_MODEL}
        onPick={vi.fn()}
        now={new Date(2026, 7, 11, 9, 0)}
      />,
    );
    expect(document.querySelector("[data-zoc-empty-greeting]")?.textContent).toBe("Good morning.");
    const subtitle = document.querySelector("[data-zoc-empty-prompt]")?.textContent ?? "";
    expect(subtitle).toContain("archivezip");
  });

  it("names where a local model runs, and where a cloud model sends the prompt", () => {
    // The canvas's own copy says "nothing is sent anywhere" unconditionally. It is true of one of
    // these two and a false promise on the other, which is why the sentence is per model.
    const { unmount } = render(
      <EmptyState workspaceRoot="/w/repo" model={LOCAL_MODEL} onPick={vi.fn()} />,
    );
    expect(document.querySelector("[data-zoc-empty-prompt]")?.textContent).toContain(
      "on this machine",
    );
    unmount();

    render(<EmptyState workspaceRoot="/w/repo" model={CLOUD_MODEL} onPick={vi.fn()} />);
    const cloud = document.querySelector("[data-zoc-empty-prompt]")?.textContent ?? "";
    expect(cloud).toContain("Anthropic");
    expect(cloud).not.toContain("on this machine");
  });

  it("gives every opener a line saying what it will do (UR13.4)", () => {
    renderPanel();
    const openers = document.querySelectorAll("[data-zoc-empty-suggestion]");
    expect(openers).toHaveLength(3);
    for (const suggestion of suggestionsFor("/home/dev/archivezip")) {
      const detail = document.querySelector(
        `[data-zoc-empty-suggestion-detail="${suggestion.id}"]`,
      )?.textContent;
      // A title alone is a gamble: "Review my changes" could mean lint, a diff read, or a test run.
      expect(detail, suggestion.id).toBe(suggestion.detail);
      expect(detail?.length ?? 0).toBeGreaterThan(12);
    }
  });

  it("does not call the first message a follow-up (UR13.5)", () => {
    renderPanel();
    const composer = document.querySelector<HTMLTextAreaElement>("textarea");
    expect(composer).not.toBeNull();
    expect(composer?.placeholder ?? "").not.toContain("follow-up");
    // Names the workspace, so the placeholder says what this composer is pointed at.
    expect(composer?.placeholder ?? "").toContain("archivezip");
  });

  it("centres the home surface and leaves the transcript's geometry alone (UR13.2)", () => {
    // The wrapper is the whole of the centring, and `display: contents` is what keeps it free for a
    // Run: if the transcript branch ever grows a real box, the virtualiser's scroll parent moves and
    // Property 48's anchoring is measuring the wrong element.
    renderPanel();
    const home = document.querySelector("[data-zoc-chat-body]");
    expect(home?.getAttribute("data-zoc-chat-body")).toBe("home");
    expect(home?.className).toContain("overflow-y-auto");

    cleanup();
    const withHistory: readonly ZocUIMessage[] = [
      { id: "m1", role: "user", parts: [{ type: "text", text: "hi" }] },
    ];
    renderPanel({ initialMessages: withHistory });
    const transcript = document.querySelector("[data-zoc-chat-body]");
    expect(transcript?.getAttribute("data-zoc-chat-body")).toBe("transcript");
    expect(transcript?.className).toBe("contents");
  });
});
