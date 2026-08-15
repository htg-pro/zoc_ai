/**
 * Isolation, end to end through the panel — ui-rebuild UR9.1, UR9.3, task 11.5.
 *
 * Feature: zoc-agent-chat-rebuild, task 11.3 (R7.8, R10.2).
 *
 * Three surfaces already have their own guards: the menu item is a checkbox, `ZocChatTransport` puts
 * `isolation` on the run request, and `WorktreeReview` reads a diff and offers three answers. What none
 * of them can see is the wiring between: whether the menu's setting reaches the request, and whether the
 * Run that got a worktree is the one the review is offered for.
 *
 * So this suite drives the real transport — the panel's own `submission` and `onRunProgress` callbacks
 * are the thing under test, and a fake transport replaces exactly those. `fetch` is stubbed instead:
 * one JSON answer for `POST /v1/runs`, then a stream carrying a terminal lifecycle so the Run settles
 * cleanly rather than through the re-attach budget.
 *
 * The negative test is the one with teeth. A review card that rendered for every settled Run would pass
 * the positive test and would offer to merge a worktree that does not exist.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, waitFor } from "@testing-library/react";

import { ChatPanel, type ChatPanelProps } from "@/features/chat/ChatPanel";
import type { ModelChoice } from "@/features/chat/header/model-catalogue";
import type { SecretStatus } from "@/lib/secure-store";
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

const MODEL: ModelChoice = {
  provider: "anthropic",
  providerLabel: "Anthropic",
  modelId: "claude-opus-5",
  label: "Opus 5",
  requiresKey: true,
  hasKey: true,
  local: false,
  contextLimit: 200_000,
};

const SECRETS: SecretStatus = { backend: "keychain", degraded: false, reason: null };

/** The runtime's terminal frame, which is what makes the settle a clean end rather than a drop. */
const COMPLETED = `id: 1\ndata: ${JSON.stringify({
  type: "data-zoc-run",
  id: "run_iso",
  data: {
    type: "run-lifecycle",
    seq: 1,
    runId: "run_iso",
    messageId: "msg_iso",
    ts: "2026-08-15T00:00:00.000Z",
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
          new Response(JSON.stringify({ runId: "run_iso", streamUrl: "/v1/runs/run_iso/stream" }), {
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

function renderPanel(overrides: Partial<ChatPanelProps> = {}) {
  const props: ChatPanelProps = {
    sessionId: "session-iso",
    sessionTitle: "A session",
    sessions: [],
    workspaceRoot: "/home/dev/archivezip",
    models: [MODEL],
    selectedModel: MODEL,
    onSelectModel: vi.fn(),
    permissionMode: "ask",
    onPermissionModeChange: vi.fn(),
    onSelectSession: vi.fn(),
    secretStatus: SECRETS,
    // The review's own reads are its suite's subject; here it only has to appear.
    ...overrides,
  };
  return render(<ChatPanel {...props} />);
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

function send(text: string): void {
  fireEvent.change(requireElement("[data-zoc-composer-input]"), { target: { value: text } });
  fireEvent.click(requireElement("[data-zoc-send]"));
}

beforeEach(() => {
  resetChatSurface();
  stubFetch();
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("Feature: zoc-agent-chat-rebuild, task 11.3: isolation reaches the runtime (UR9.1)", () => {
  it("asks for a worktree only after the menu setting is turned on", async () => {
    renderPanel();
    openMenu();
    await waitFor(() => {
      expect(query('[data-zoc-menu-action="isolation"]')).not.toBeNull();
    });
    const toggle = requireElement('[data-zoc-menu-action="isolation"]');
    // Off by default: the worktree is a choice, and a default that branched every Run would surprise.
    expect(toggle.getAttribute("aria-checked")).toBe("false");

    fireEvent.click(toggle);
    await waitFor(() => {
      expect(
        requireElement('[data-zoc-menu-action="isolation"]').getAttribute("aria-checked"),
      ).toBe("true");
    });

    send("refactor the store");
    await waitFor(() => {
      expect(posted).toHaveLength(1);
    });
    expect(posted[0]?.isolation).toBe(true);
  });

  it("sends no isolation field at all when the setting was never touched", async () => {
    renderPanel();
    send("explain the store");
    await waitFor(() => {
      expect(posted).toHaveLength(1);
    });
    // Absent rather than `false`: the runtime's schema defaults it, and an explicit `false` would be a
    // second place for the two to disagree.
    expect(posted[0]).not.toHaveProperty("isolation");
    expect(query("[data-zoc-worktree-review]")).toBeNull();
  });
});

describe("Feature: zoc-agent-chat-rebuild, task 11.3: the review follows the isolated Run (UR9.3)", () => {
  it("offers the review for the Run that got the worktree, once it has settled", async () => {
    renderPanel();
    openMenu();
    await waitFor(() => {
      expect(query('[data-zoc-menu-action="isolation"]')).not.toBeNull();
    });
    fireEvent.click(requireElement('[data-zoc-menu-action="isolation"]'));
    send("refactor the store");

    await waitFor(() => {
      expect(query("[data-zoc-worktree-review]")).not.toBeNull();
    });
    // Named after the Run the runtime opened, which is what `worktree_merge` will be asked about.
    expect(query("[data-zoc-worktree-review]")?.getAttribute("data-zoc-worktree-review")).toBe(
      "run_iso",
    );
    // Keep dismisses without touching git, so the card can leave the panel between Runs.
    fireEvent.click(requireElement("[data-zoc-worktree-keep]"));
    await waitFor(() => {
      expect(query("[data-zoc-worktree-review]")).toBeNull();
    });
  });

  it("offers no review and no worktree setting to a viewer (R1.4)", async () => {
    renderPanel({ readOnly: true });
    await waitFor(() => {
      expect(query("[data-zoc-chat-header]")).not.toBeNull();
    });
    expect(query("[data-zoc-worktree-review]")).toBeNull();
    // The menu stays — it is also the overflow target — but the item that would branch someone else's
    // checkout is absent rather than disabled, which is how the panel gates every mutating control.
    openMenu();
    await waitFor(() => {
      expect(query("[data-zoc-chat-menu-panel]")).not.toBeNull();
    });
    expect(query('[data-zoc-menu-action="isolation"]')).toBeNull();
  });
});
