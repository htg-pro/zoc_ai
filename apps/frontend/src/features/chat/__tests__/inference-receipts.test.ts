/** Feature: zoc-agent-chat-rebuild, R7.4, R15.2, R27.1, R27.4 — exact counters, durable ownership, and honest measurement gaps. */
import { describe, expect, it } from "vitest";
import {
  inferenceFigures,
  inferenceReceiptsOf,
  nativeInferenceFigures,
} from "../inference-receipts";
import { message, receipt, usage } from "./inference-receipt-fixtures";

describe("per-request runtime figures", () => {
  it("subtracts large monotonic nanosecond timestamps before floating-point conversion", () => {
    expect(inferenceFigures(receipt())).toEqual({
      firstOutput: "1.500 ms",
      requestDuration: "1.000 s",
      throughput: "100.0 tok/s",
      outputTokens: "100",
    });
  });

  it("does not turn absent counters or failed partial counters into measured throughput", () => {
    expect(
      inferenceFigures(receipt({ outputTokens: null, usageComplete: false })).throughput,
    ).toMatch(/incomplete/);
    const failed = inferenceFigures(
      receipt({
        status: "failed",
        usageComplete: false,
        outputTokens: 32,
        error: { code: "provider_error", message: "Connection lost" },
      }),
    );
    expect(failed.throughput).toMatch(/did not complete/);
    expect(failed.outputTokens).toBe("32 · incomplete");
    expect(failed.firstOutput).toBe("1.500 ms");
  });

  it("distinguishes a complete zero counter, no first output, and a zero-duration interval", () => {
    expect(
      inferenceFigures(receipt({ outputTokens: 0, firstOutputNs: null, firstOutputKind: null })),
    ).toMatchObject({
      outputTokens: "0",
      throughput: "0.0 tok/s",
      firstOutput: "No output was observed.",
    });
    expect(
      inferenceFigures(
        receipt({
          completedNs: receipt().requestStartedNs,
          firstOutputNs: null,
          firstOutputKind: null,
        }),
      ).throughput,
    ).toMatch(/zero or invalid/);
  });
});

describe("durable per-turn ownership", () => {
  it("prefers the highest canonical usage revision, including empty arrays, over mirrored metadata", () => {
    const canonical = message(
      "r1",
      [receipt()],
      [
        { type: "data-zoc-usage", data: usage("r1", [], 9) },
        { type: "data-zoc-usage", data: usage("r1", [receipt({ requestId: "old" })], 3) },
      ],
    );
    expect(inferenceReceiptsOf(canonical, "r1").receipts).toEqual([]);
  });

  it("restores metadata when an old usage part lacks receipts or stores null", () => {
    for (const inferenceReceipts of [null, undefined]) {
      const part = { ...usage("r1", null), inferenceReceipts };
      const restored = message("r1", [receipt()], [{ type: "data-zoc-usage", data: part }]);
      expect(inferenceReceiptsOf(restored, "r1").receipts).toHaveLength(1);
    }
  });

  it("cannot display another run's usage or metadata as this turn's measurements", () => {
    const own = receipt({ requestId: "owned-request" });
    const foreign = receipt({ requestId: "foreign-request" });
    const restored = message(
      "r2",
      [own],
      [{ type: "data-zoc-usage", data: usage("r1", [foreign]) }],
    );
    expect(inferenceReceiptsOf(restored, "r2").receipts.map((item) => item.requestId)).toEqual([
      "owned-request",
    ]);
    expect(inferenceReceiptsOf(restored, "r3").receipts).toEqual([]);
  });

  it("reconciles duplicate request identities without merging distinct runtime lifetimes", () => {
    const restored = message("r1", [
      receipt(),
      receipt({ outputTokens: 120 }),
      receipt({ clockId: "runtime-2" }),
    ]);
    expect(
      inferenceReceiptsOf(restored, "r1").receipts.map((item) => [item.clockId, item.outputTokens]),
    ).toEqual([
      ["runtime-2", 100],
      ["runtime-1", 120],
    ]);
  });

  it("reports malformed saved measurements and bounds inspection of corrupt oversized arrays", () => {
    const restored = message("r1", [receipt()]);
    restored.metadata!.inferenceReceipts = [
      receipt({ requestStartedNs: "-10" }),
      receipt({ firstOutputNs: "bad" }),
      receipt(),
    ];
    expect(inferenceReceiptsOf(restored, "r1")).toMatchObject({
      unreadable: 2,
      receipts: [receipt()],
    });
    restored.metadata!.inferenceReceipts = Array.from({ length: 4100 }, (_, index) =>
      receipt({ requestId: `r-${index}` }),
    );
    expect(inferenceReceiptsOf(restored, "r1")).toMatchObject({ omitted: 4, unreadable: 0 });
    expect(inferenceReceiptsOf(restored, "r1").receipts).toHaveLength(4096);
  });
});

describe("validated native generation timing", () => {
  const native = () =>
    receipt({
      providerId: "local-llamacpp",
      providerResponseId: "llama-response-1",
      nativeTimings: {
        source: "llama-server-timings",
        promptTokens: 20,
        promptMs: 5,
        predictedTokens: 100,
        predictedMs: 50,
      },
    });

  it("shows provider timing separately from full-request runtime throughput", () => {
    expect(nativeInferenceFigures(native())).toEqual({
      promptDuration: "5.000 ms",
      generationDuration: "50.000 ms",
      generationRate: "2000.0 tok/s",
    });
    expect(inferenceFigures(native()).throughput).toBe("100.0 tok/s");
  });

  it("refuses cloud, failed, mismatched, zero-duration, and contradictory native timing fields", () => {
    const base = native();
    for (const candidate of [
      { ...base, providerId: "openai" },
      { ...base, providerId: "llamacpp" },
      { ...base, providerResponseId: null },
      { ...base, providerResponseId: "" },
      { ...base, status: "failed" as const },
      { ...base, usageComplete: false },
      { ...base, outputTokens: 99 },
      { ...base, nativeTimings: { ...base.nativeTimings!, predictedMs: 0 } },
      { ...base, nativeTimings: { ...base.nativeTimings!, predictedMs: Infinity } },
      { ...base, nativeTimingsUnavailableReason: "missing" },
      { ...base, nativeTimings: { ...base.nativeTimings!, promptMs: 960 } },
    ])
      expect(nativeInferenceFigures(candidate)).toBeNull();
  });

  it("accepts native duration at the observed interval and rejects any excess", () => {
    const base = native();
    expect(
      nativeInferenceFigures({
        ...base,
        nativeTimings: { ...base.nativeTimings!, promptMs: 0, predictedMs: 1000 },
      }),
    ).not.toBeNull();
    expect(
      nativeInferenceFigures({
        ...base,
        nativeTimings: { ...base.nativeTimings!, promptMs: 0, predictedMs: 1000.001 },
      }),
    ).toBeNull();
  });
});
