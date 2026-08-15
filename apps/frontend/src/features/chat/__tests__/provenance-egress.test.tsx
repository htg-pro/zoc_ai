/**
 * No provenance record leaves the machine — ui-rebuild UR7.8, task 9.7. `[Security-relevant]`
 *
 * Feature: zoc-agent-chat-rebuild, task 27.2 (R24.1) — the marker this tree's traceability gate
 * scans for. Feature: zoc-ui-rebuild, task 9.7. This is the requirement that makes the
 * Provenance_Ledger trustworthy rather than telemetry: it records the model, the prompt hash, the
 * transcript URI and the exact lines of the user's code that a Run wrote. Every one of those is the
 * kind of fact §11.2 spends a closed schema keeping out of the upload channel.
 *
 * ## Three claims, because there are three ways a record could get out
 *
 * 1. The surface that displays one makes no request. Every control on the provenance block is
 *    driven here, and both transports a renderer has — `fetch` and the telemetry channel — are
 *    watched while it happens.
 * 2. The uploadable channel refuses a record even when the type system is bypassed. `trackEvent`
 *    is typed against {@link TelemetryEvents}, so a call site cannot pass one *in TypeScript* —
 *    but a cast, a JS caller, or a future `Record<string, unknown>` overload can. The runtime
 *    backstop is what has to hold then.
 * 3. Export is a file write. The action named "Export" produces a path, and the card's own
 *    rendering names no `http` destination — the mirror of `provenance.rs`'s byte assertion.
 *
 * `provenance.rs`'s own `the_ledger_module_cannot_send_anything` covers the fourth way — Rust
 * reaching the network directly, where no renderer test can see it.
 *
 * ## What would make this vacuous
 *
 * A `fetch` that is not stubbed: jsdom's `fetch` rejects on its own, so a component that tried to
 * post would fail silently inside a `void` handler and the suite would stay green. The stub below
 * resolves, and is asserted on by call count rather than by outcome.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";

const bridge = vi.hoisted(() => ({
  desktopConfigGet: vi.fn(async () => ({ telemetry_opt_in: true })),
  telemetryEvent: vi.fn(async () => undefined),
  telemetryLog: vi.fn(async () => undefined),
  telemetryStats: vi.fn(async () => ({ opted_in: true, events: 0, bytes: 0, path: "" })),
  telemetryDrain: vi.fn(async () => []),
  offlineStatus: vi.fn(async () => ({
    enabled: false,
    enforced_by_env: false,
    allow_list: [],
    blocked_categories: [],
  })),
}));

vi.mock("@/lib/tauri-bridge", () => bridge);

import { PlanRow } from "@/features/chat/review/PlanRow";
import { applyReceiptOf } from "@/features/chat/review/apply-receipt";
import { INITIAL_CHAT_SURFACE_STATE, useChatSurface } from "@/features/chat/store";
import { __setConsentForTests, isTelemetrySafePayload, trackEvent } from "@/lib/telemetry";
import type { ProvenanceRecord } from "@/lib/tauri-bridge";
import type { DiffPart, Hunk, PlanPart } from "@zoc-studio/shared-types";

/** A complete record, with every field the ledger writes (`provenance.rs`'s `ProvenanceRecord`). */
const RECORD: ProvenanceRecord = {
  checkpoint_id: "ckpt_egress",
  run_id: "run_77",
  model_id: "qwen2.5-coder-7b",
  conversation_mode: "agent",
  prompt_hash: "sha256:c0ffeec0ffeec0ffeec0ffee",
  timestamp: "2026-08-15T09:00:00.000Z",
  transcript_uri: "zoc://sessions/s9/runs/run_77",
  files: [{ path: "src/billing.ts", start_line: 40, end_line: 61, post_digest: "sha256:disk" }],
  superseded: false,
};

const PATCH = "@@ -10,2 +10,3 @@\n context\n-old\n+new\n+added\n";

function planWithReceipt(): { plan: PlanPart; diffs: DiffPart[] } {
  const hunk: Hunk = {
    hunkId: "h1",
    oldStart: 10,
    oldLines: 2,
    newStart: 10,
    newLines: 3,
    patch: PATCH,
  };
  const diffs: DiffPart[] = [
    {
      type: "diff",
      seq: 1,
      runId: "run_77",
      messageId: "msg_1",
      ts: "2026-08-15T09:00:00.000Z",
      agentName: null,
      planId: "plan_egress",
      path: "src/billing.ts",
      action: "modify",
      sourcePath: null,
      language: "typescript",
      hunks: [hunk],
      baseDigest: "sha256:base",
      stale: false,
    },
  ];
  const plan: PlanPart = {
    type: "plan",
    seq: 0,
    runId: "run_77",
    messageId: "msg_1",
    ts: "2026-08-15T09:00:00.000Z",
    agentName: null,
    planId: "plan_egress",
    title: "Change the billing rate",
    files: [
      {
        path: "src/billing.ts",
        action: "modify",
        sourcePath: null,
        rationale: "the rate moved",
        addedLines: 2,
        removedLines: 1,
        hunkCount: 1,
      },
    ],
    verificationCommand: null,
  };
  return { plan, diffs };
}

let fetchSpy: ReturnType<typeof vi.fn>;

beforeEach(() => {
  useChatSurface.setState(
    { ...INITIAL_CHAT_SURFACE_STATE, expanded: new Set<string>(), hunkDecisions: {} },
    false,
  );
  __setConsentForTests(true);
  vi.clearAllMocks();
  // Resolves rather than rejects: a refusing stub cannot tell "nothing was sent" from
  // "something was sent and the failure was swallowed".
  fetchSpy = vi.fn(async () => new Response("{}", { status: 200 }));
  vi.stubGlobal("fetch", fetchSpy);
  vi.stubGlobal("sendBeacon", undefined);
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  __setConsentForTests(null);
});

describe("Feature: zoc-ui-rebuild, task 9.7: the provenance surface performs no egress", () => {
  it("drives every control on the block without one request or one telemetry event", async () => {
    const { plan, diffs } = planWithReceipt();
    const exported = vi.fn(async (path?: string) => ({
      path: path === undefined ? "/w/.zoc/workspace.md" : "/w/.zoc/billing.md",
      records: path === undefined ? 3 : 1,
    }));
    const trailer = vi.fn(async () => undefined);
    const receipt = applyReceiptOf(
      plan,
      { checkpointId: "ckpt_egress", appliedPaths: ["src/billing.ts"], error: null },
      RECORD,
    );

    const { container } = render(
      <PlanRow
        plan={plan}
        diffs={diffs}
        receipt={receipt}
        onExportProvenance={exported}
        onCopyCommitTrailer={trailer}
      />,
    );

    // The record is on screen, so this is the state in which a leak would happen.
    expect(screen.getByRole("link", { name: /Run run_77/i })).toBeInTheDocument();

    // The trailer goes first only so the status line settles on an export: all three
    // handlers write the same slot, and the last one to resolve is what stays on screen.
    fireEvent.click(screen.getByRole("button", { name: /Copy commit trailer/i }));
    await waitFor(() => expect(trailer).toHaveBeenCalledWith("run_77"));
    for (const control of screen.getAllByRole("button", { name: /Export/i })) {
      fireEvent.click(control);
    }
    // Both export controls, named: a PlanRow that dropped one would otherwise quietly
    // narrow what this test covers while still passing.
    await waitFor(() => expect(exported.mock.calls).toEqual([["src/billing.ts"], [undefined]]));

    expect(fetchSpy).not.toHaveBeenCalled();
    expect(bridge.telemetryEvent).not.toHaveBeenCalled();
    expect(bridge.telemetryLog).not.toHaveBeenCalled();
    // `provenance.rs`'s `records_contain_hashes_but_never_prompt_text` makes this claim about
    // the ledger bytes; this is the same claim about what the card draws from them. Every
    // locator on the surface is app-local, and the report it reports writing is a path.
    for (const link of container.querySelectorAll("a")) {
      expect(link.getAttribute("href")).toMatch(/^zoc:\/\//);
    }
    expect(container.textContent ?? "").not.toMatch(/https?:\/\//);
    await waitFor(() =>
      expect(screen.getByText(/Exported \d+ records? to \/w\/\.zoc\//)).toBeInTheDocument(),
    );
  });
});

describe("Feature: zoc-ui-rebuild, task 9.7: the upload channel refuses a record", () => {
  it("drops a record passed through a cast, with consent already granted", async () => {
    // The type system is bypassed exactly the way a JS caller or a future untyped
    // overload would bypass it. Consent is on, so the backstop is the only thing left.
    await trackEvent("plugin_installed", RECORD as unknown as Record<string, never>);
    expect(bridge.telemetryEvent).not.toHaveBeenCalled();

    // A payload with no record in it still reaches the store, so the assertion above is
    // the backstop rejecting *this* value rather than consent or a broken mock.
    await trackEvent("plugin_installed", {});
    expect(bridge.telemetryEvent).toHaveBeenCalledTimes(1);
  });

  it("rejects the record whole, and names which fields do it", () => {
    expect(isTelemetrySafePayload(RECORD)).toBe(false);
    // `prompt_hash` and `files` are what FORBIDDEN_TELEMETRY_KEY catches. This is a
    // deliberate coupling: renaming either to a word the pattern does not know would
    // silently re-open the channel, and this line is what fails when it happens.
    expect(isTelemetrySafePayload({ prompt_hash: RECORD.prompt_hash })).toBe(false);
    expect(isTelemetrySafePayload({ files: RECORD.files })).toBe(false);
    // Nested, because a record inside an otherwise-innocent envelope is the likelier
    // accident — `{ run_completed: { ..., provenance: record } }`.
    expect(isTelemetrySafePayload({ mode: "agent", provenance: RECORD })).toBe(false);
    expect(isTelemetrySafePayload({ mode: "agent", extra: [{ deep: RECORD }] })).toBe(false);
  });
});
