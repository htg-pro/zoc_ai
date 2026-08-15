/**
 * The ledger answers for a line range — ui-rebuild UR7.5, task 9.4. `[Guard]`
 *
 * The Rust command, its capability entry and `provenanceQuery` all existed before this feature and
 * were exercised only by tests: nothing in the app asked the question, so "query by path and line
 * range" was reachable from a unit test and from nowhere a user could stand. These tests cover the
 * two halves that were missing — the wording of the answer, and the arguments the question is
 * asked with — and the third half (the editor action that asks it) is guarded next to the fake
 * Monaco in `inline-completions-monaco.test.tsx`.
 *
 * The distinction the error case exists for: `provenanceQuery` used to swallow every failure into
 * `[]`, which renders "the ledger could not be read" as "no Run wrote this line". A provenance
 * surface that does that is worse than one that is absent, so it is asserted here that the two
 * outcomes do not collapse into each other.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const bridge = vi.hoisted(() => ({ provenanceQuery: vi.fn() }));
const toasts = vi.hoisted(() => ({
  success: vi.fn(),
  info: vi.fn(),
  error: vi.fn(),
}));

vi.mock("@/lib/tauri-bridge", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/tauri-bridge")>()),
  provenanceQuery: bridge.provenanceQuery,
}));
vi.mock("@/components/ui/toast", () => ({ toast: toasts }));

import { describeProvenance, provenanceAnswer } from "@/features/editor/provenance-lens";
import type { ProvenanceRecord } from "@/lib/tauri-bridge";

function record(over: Partial<ProvenanceRecord> = {}): ProvenanceRecord {
  return {
    checkpoint_id: "ckpt_1",
    run_id: "run_41",
    model_id: "qwen2.5-coder-7b",
    conversation_mode: "agent",
    prompt_hash: "sha256:aa",
    timestamp: "2026-08-13T11:02:00.000Z",
    transcript_uri: "zoc://sessions/s1/runs/run_41",
    files: [{ path: "src/billing.ts", start_line: 40, end_line: 61, post_digest: "sha256:d" }],
    superseded: false,
    ...over,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe("Feature: zoc-ui-rebuild, task 9.4: the answer names the Run, the model and the time", () => {
  it("titles the newest record and counts the earlier ones rather than dropping them", () => {
    const older = record({ run_id: "run_10", model_id: "old-model", conversation_mode: "plan" });
    const newest = record({
      run_id: "run_41",
      timestamp: "2026-08-14T09:00:00.000Z",
      files: [
        { path: "src/billing.ts", start_line: 44, end_line: 44, post_digest: "sha256:d" },
        { path: "src/other.ts", start_line: 1, end_line: 900, post_digest: "sha256:e" },
      ],
    });

    const answer = provenanceAnswer([older, newest], "src/billing.ts", 44, 44);

    expect(answer.title).toBe("Run run_41 · qwen2.5-coder-7b");
    expect(answer.record).toBe(newest);
    // The ledger is append-only, so the earlier Run is history rather than noise.
    expect(answer.description).toContain("1 earlier record for these lines");
    expect(answer.description).toContain("agent mode");
    expect(answer.description).toContain("2026-08-14T09:00:00.000Z");
    // UR7.5's "link to that Run's transcript": the locator, not just the Run's name.
    expect(answer.description).toContain("zoc://sessions/s1/runs/run_41");
    // The span is this path's lines only: `src/other.ts`'s 1–900 belongs to another file.
    expect(answer.description).toContain("L44");
    expect(answer.description).not.toContain("L900");
    expect(answer.description).not.toContain("superseded");
  });

  it("reports the query's own superseded verdict, and pluralises the earlier records", () => {
    const answer = provenanceAnswer(
      [record({ run_id: "a" }), record({ run_id: "b" }), record({ superseded: true })],
      "src/billing.ts",
      40,
      61,
    );

    expect(answer.description).toContain("edited since, so this record is superseded");
    expect(answer.description).toContain("2 earlier records for these lines");
    expect(answer.description).toContain("L40–L61");
  });

  it("says no Run wrote the range, in the user's own line numbers", () => {
    const one = provenanceAnswer([], "src/billing.ts", 12, 12);
    expect(one.title).toBe("No recorded Run wrote line 12");
    expect(one.description).toContain("src/billing.ts line 12");
    expect(one.record).toBeNull();

    const many = provenanceAnswer([], "src/billing.ts", 4, 9);
    expect(many.title).toBe("No recorded Run wrote lines 4–9");
  });
});

describe("Feature: zoc-ui-rebuild, task 9.4: the question reaches the ledger", () => {
  it("asks with the selection's range low-to-high and reports the hit", async () => {
    bridge.provenanceQuery.mockResolvedValueOnce([record()]);

    // Deliberately backwards: a Monaco selection dragged upwards has start > end, and
    // Rust's `safe_relative` range check refuses an inverted range.
    const answer = await describeProvenance("src/billing.ts", 61, 40);

    expect(bridge.provenanceQuery).toHaveBeenCalledWith({
      path: "src/billing.ts",
      startLine: 40,
      endLine: 61,
    });
    expect(answer?.title).toBe("Run run_41 · qwen2.5-coder-7b");
    expect(toasts.success).toHaveBeenCalledTimes(1);
    expect(toasts.info).not.toHaveBeenCalled();
    expect(toasts.error).not.toHaveBeenCalled();
  });

  it("shows an empty answer as information, not as a failure", async () => {
    bridge.provenanceQuery.mockResolvedValueOnce([]);

    const answer = await describeProvenance("src/billing.ts", 3, 3);

    expect(answer?.record).toBeNull();
    expect(toasts.info).toHaveBeenCalledTimes(1);
    expect(toasts.success).not.toHaveBeenCalled();
    expect(toasts.error).not.toHaveBeenCalled();
  });

  it("does not turn an unreadable ledger into 'no Run wrote this'", async () => {
    bridge.provenanceQuery.mockRejectedValueOnce(new Error("no workspace is open"));

    const answer = await describeProvenance("src/billing.ts", 3, 3);

    expect(answer).toBeNull();
    expect(toasts.error).toHaveBeenCalledTimes(1);
    const [title, options] = toasts.error.mock.calls[0] as [string, { description: string }];
    expect(title).not.toMatch(/no recorded run/i);
    expect(options.description).toBe("no workspace is open");
    expect(toasts.info).not.toHaveBeenCalled();
    expect(toasts.success).not.toHaveBeenCalled();
  });

  it("asks nothing when no file is open", async () => {
    // `workspaceRelative(null-ish)` is "", which Rust would refuse anyway; the point is
    // that a keybinding pressed with no editor open produces no toast at all.
    await expect(describeProvenance("", 1, 1)).resolves.toBeNull();
    expect(bridge.provenanceQuery).not.toHaveBeenCalled();
    expect(toasts.error).not.toHaveBeenCalled();
    expect(toasts.info).not.toHaveBeenCalled();
  });
});
