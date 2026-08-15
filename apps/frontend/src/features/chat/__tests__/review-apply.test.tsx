/**
 * The review card's Apply, end to end from the click — ui-rebuild UR2.5.8.
 *
 * Feature: zoc-agent-chat-rebuild, task 18.2 (R10.3, R11.7).
 *
 * Apply **is** the pending write's approval, narrowed to the ticked hunks. Two things follow from
 * that identity and both are asserted here: the decision that leaves the panel carries exactly the
 * selection, and it goes out as an approval of the pending request rather than through some second
 * path to the filesystem. `workspace_apply_hunks` is the single gated mutation path (R10.16), so a
 * renderer that wrote by any other route would be a write the permission gate never saw.
 *
 * The runtime half — the broker carrying the selection, the gate narrowing the call, and the refusal
 * when a selection matches nothing — has its own suites in `agent-runtime`.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import type { ChatTransport, UIMessageChunk } from "ai";
import type { DiffPart, RunLifecyclePart } from "@zoc-studio/shared-types";

import { ChatPanel, type ChatPanelProps } from "@/features/chat/ChatPanel";
import { base, DIFF_FRESH, PERMISSION, PLAN } from "@/features/chat/story-fixtures";
import type { ModelChoice } from "@/features/chat/header/model-catalogue";
import { FILE_LEVEL_DECISION, useChatSurface } from "@/features/chat/store";
import type { SecretStatus } from "@/lib/secure-store";
import type { ZocUIMessage } from "@/features/chat/wire/ui-message";
import { installFakeLayout, resetChatSurface } from "./transcript-harness";

interface Decision {
  readonly requestId: string;
  readonly decision: string;
  readonly scope?: string;
  readonly selection?: { hunkIds: readonly string[]; acceptedFiles: readonly string[] };
}

/** Records decisions and opens no stream: the panel is mounted on a restored transcript. */
class RecordingTransport implements ChatTransport<ZocUIMessage> {
  readonly decided: Decision[] = [];

  sendMessages(): Promise<ReadableStream<UIMessageChunk>> {
    return Promise.resolve(new ReadableStream<UIMessageChunk>({ start: () => {} }));
  }

  reconnectToStream(): Promise<ReadableStream<UIMessageChunk> | null> {
    return Promise.resolve(null);
  }

  decideApproval(_runId: string, request: Decision): Promise<void> {
    this.decided.push(request);
    return Promise.resolve();
  }
}

const MODEL: ModelChoice = {
  provider: "llamacpp",
  providerLabel: "Local (llama.cpp)",
  modelId: "qwen2.5-coder-7b",
  label: "Qwen2.5-Coder 7B",
  requiresKey: false,
  hasKey: true,
  local: true,
  contextLimit: 32_768,
};

const HEALTHY_SECRETS: SecretStatus = { backend: "keychain", degraded: false, reason: null };

/**
 * The plan's rename, as the runtime emits it: a Diff_Part with an empty `hunks` array (ui-rebuild 4.6).
 *
 * `applicableHunks` iterates the *diffs*, not the plan's file list, so a rename with no diff part is a
 * file the card cannot accept — the plan row would list it and `acceptedFiles` would stay empty for
 * ever. Which is why the file-level case needs this part rather than only `PLAN`'s third entry.
 */
const DIFF_RENAME: DiffPart = {
  ...base(47),
  type: "diff",
  planId: PLAN.planId,
  path: "apps/frontend/src/features/chat/transcript-rows.ts",
  action: "rename",
  sourcePath: "apps/frontend/src/features/chat/rows.ts",
  baseDigest: "sha256:4c2d",
  stale: false,
  hunks: [],
};

/**
 * The Run that is waiting on the decision.
 *
 * Not decoration: `handleDecide` posts to `run.runId`, which `panel-state` reads from the newest
 * `data-zoc-run` part and from nothing else. A pending write always belongs to a live Run — the write
 * is what it is blocked on — so a transcript with a permission request and no lifecycle part is a state
 * the runtime cannot produce, and a panel mounted on one would silently drop every decision.
 */
const RUN_AWAITING: RunLifecyclePart = {
  ...base(44),
  type: "run-lifecycle",
  state: "awaiting-approval",
};

/**
 * A transcript holding a plan, its two diffs, the Run, and the write's pending approval.
 *
 * The plan matters: `PlanRow` is the review surface, so the diffs have to arrive under a plan for
 * Apply to exist at all. Diff parts with no plan render as standalone rows and the dock's Approve is
 * the only decision available — which is the honest behaviour, not a gap.
 */
function transcript(): readonly ZocUIMessage[] {
  return [
    {
      id: "m-assistant",
      role: "assistant",
      parts: [
        { type: "data-zoc-run", data: RUN_AWAITING },
        { type: "data-zoc-plan", data: PLAN },
        { type: "data-zoc-diff", data: DIFF_FRESH },
        { type: "data-zoc-diff", data: DIFF_RENAME },
        { type: "data-zoc-permission", data: PERMISSION },
      ],
    } as unknown as ZocUIMessage,
  ];
}

let transport: RecordingTransport;

function renderPanel(overrides: Partial<ChatPanelProps> = {}) {
  transport = new RecordingTransport();
  const props: ChatPanelProps = {
    sessionId: "session-apply",
    sessionTitle: "A session",
    sessions: [],
    workspaceRoot: "/home/dev/archivezip",
    initialMessages: transcript(),
    models: [MODEL],
    selectedModel: MODEL,
    onSelectModel: vi.fn(),
    permissionMode: "ask",
    onPermissionModeChange: vi.fn(),
    onSelectSession: vi.fn(),
    secretStatus: HEALTHY_SECRETS,
    transport,
    ...overrides,
  };
  return render(<ChatPanel {...props} />);
}

/**
 * Tick a decision the way a hunk row would, and let the card see it.
 *
 * `act` rather than a bare `setState`: the mounted card reads the store through `useSyncExternalStore`,
 * so React schedules that re-render and does not flush it before the next statement. Without the wrap
 * every assertion below would read the pre-decision DOM — Apply disabled, `(0)` — and the file would
 * report the production path broken while it works.
 */
function decide(planId: string, path: string, hunkId: string): void {
  act(() => {
    useChatSurface.getState().decideHunk(planId, path, hunkId, "accepted");
  });
}

const apply = (): HTMLButtonElement => {
  const control = document.querySelector<HTMLButtonElement>("[data-zoc-plan-apply]");
  if (control === null) throw new Error("no Apply control");
  return control;
};

afterEach(() => {
  cleanup();
  resetChatSurface();
  restoreLayout?.();
  restoreLayout = null;
});

let restoreLayout: (() => void) | null = null;

beforeEach(() => {
  // jsdom has no layout engine, so the virtualiser measures every row at 0px and renders none of
  // them. The harness patches the four properties it reads; without it this file would assert the
  // absence of a control that is absent for the wrong reason.
  restoreLayout = installFakeLayout();
});

describe("Feature: zoc-agent-chat-rebuild, task 18.2: Apply narrows the pending approval", () => {
  it("offers Apply against the plan, disabled until something is accepted", () => {
    renderPanel();
    // R10.3 read as a precondition: with nothing ticked there is nothing to apply.
    expect(apply().disabled).toBe(true);
    expect(apply().textContent).toContain("(0)");
  });

  it("sends exactly the accepted hunk as an approval of the pending request", () => {
    renderPanel();
    const hunkId = DIFF_FRESH.hunks[0]?.hunkId as string;
    decide(PLAN.planId, DIFF_FRESH.path, hunkId);

    expect(apply().disabled).toBe(false);
    fireEvent.click(apply());

    expect(transport.decided).toHaveLength(1);
    const decision = transport.decided[0];
    // An approval of the write that is waiting — not a second write path.
    expect(decision?.requestId).toBe(PERMISSION.requestId);
    expect(decision?.decision).toBe("approve");
    expect(decision?.scope).toBe("call");
    expect(decision?.selection?.hunkIds).toEqual([hunkId]);
    expect(decision?.selection?.acceptedFiles).toEqual([]);
  });

  it("carries a file-level accept for a change with no hunks to tick", () => {
    renderPanel();
    const rename = "apps/frontend/src/features/chat/transcript-rows.ts";
    decide(PLAN.planId, rename, FILE_LEVEL_DECISION);

    expect(apply().disabled).toBe(false);
    fireEvent.click(apply());

    // A rename has no hunk id, so `acceptedFiles` is the only thing that can carry it.
    expect(transport.decided[0]?.selection?.hunkIds).toEqual([]);
    expect(transport.decided[0]?.selection?.acceptedFiles).toEqual([rename]);
  });

  it("offers no Apply to a read-only viewer", () => {
    // R1.4: a viewer reads the diff and decides nothing, and the control is absent rather than
    // disabled.
    renderPanel({ readOnly: true });
    expect(document.querySelector("[data-zoc-plan-apply]")).toBeNull();
  });
});
