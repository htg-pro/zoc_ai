/** Feature: zoc-agent-chat-rebuild, task 21, R16.1, R25.1, R25.6. */
import { describe, expect, it, vi } from "vitest";
import { tool } from "ai";
import { MockLanguageModelV3 } from "ai/test";
import type { SubagentProgress } from "@zoc-studio/shared-types";
import { z } from "zod";
import { RunManager } from "../../agent/run-driver.ts";
import { RunStore, SlotManager } from "../../agent/run-store.ts";
import type { ZocUIChunk, ZocUIMessage } from "../../agent/build-agent.ts";
import type { DurableTranscriptHistory } from "../../agent/durable-transcript.ts";
import { createManagedSubagentExecutor } from "../managed-subagent.ts";
import { historyFrom } from "../../agent/transcript-history.ts";
import { createRunWriter } from "../../agent/writer.ts";

function fixture(checkpoint: () => Promise<void> = async () => {}) {
  let close!: () => void;
  let pushProgress!: (progress: SubagentProgress) => void;
  const settled = vi.fn(async (_messages: readonly ZocUIMessage[]) => void _messages);
  const manager = new RunManager({
    store: new RunStore(),
    slots: new SlotManager({ capacity: 1 }),
    graceMs: 1,
  });
  const parent = manager.submit({
    runId: "parent",
    messageId: "parent_message",
    sessionId: "s",
    provider: "local-llamacpp",
    model: "test",
    conversationMode: "agent",
    permissionMode: "ask",
    open: (binding) => {
      binding.persistOnCheckpoint?.(checkpoint);
      binding.persistOnSettled?.(settled);
      return new ReadableStream<ZocUIChunk>({
        start: (controller) => {
          controller.enqueue({ type: "start", messageId: "parent_message" });
          close = () => controller.close();
          const writer = createRunWriter({
            runId: binding.runId,
            messageId: binding.messageId,
            writer: { write: (chunk) => controller.enqueue(chunk as ZocUIChunk) },
          });
          pushProgress = (progress) =>
            writer.activity({ activityId: progress.childRunId, progress });
        },
      });
    },
  });
  const transcripts = {
    checkpoint: vi.fn(async (_input: Parameters<DurableTranscriptHistory["checkpoint"]>[0]) => {
      void _input;
    }),
    persist: vi.fn(async (_input: Parameters<DurableTranscriptHistory["persist"]>[0]) => {
      void _input;
    }),
  };
  const onUsage = vi.fn();
  return {
    manager,
    parent,
    close: () => close(),
    transcripts,
    onUsage,
    settled,
    onProgress: vi.fn((progress: SubagentProgress) => pushProgress(progress)),
  };
}
const input = {
  task: "Investigate parser",
  label: "parser",
  instructions: "Read the parser",
  descriptors: [
    {
      name: "declare_complete",
      kind: "read" as const,
      description: "done",
      tool: tool({ inputSchema: z.object({ summary: z.string() }) }),
    },
  ],
  experimentalContext: {},
  maxSteps: 3,
};

const readStep = () => ({
  content: [
    { type: "text" as const, text: "The parser was read." },
    {
      type: "tool-call" as const,
      toolCallId: "read",
      toolName: "workspace_read",
      input: JSON.stringify({ path: "parser.ts" }),
    },
  ],
  finishReason: { unified: "tool-calls" as const, raw: undefined },
  usage: {
    inputTokens: { total: 5, noCache: 5, cacheRead: 0, cacheWrite: 0 },
    outputTokens: { total: 3, text: 3, reasoning: 0 },
  },
  warnings: [],
});
const completeStep = () => ({
  ...readStep(),
  content: [
    {
      type: "tool-call" as const,
      toolCallId: "done",
      toolName: "declare_complete",
      input: JSON.stringify({ summary: "Parser reviewed." }),
    },
  ],
});
function withRead(execute: (input: { path: string }) => Promise<unknown>) {
  return {
    ...input,
    descriptors: [
      ...input.descriptors,
      {
        name: "workspace_read",
        kind: "read" as const,
        description: "",
        tool: tool({ inputSchema: z.object({ path: z.string() }), execute }),
      },
    ],
  };
}
function readReceipt(messages: readonly ZocUIMessage[]): boolean {
  return messages.some((message) =>
    message.parts.some(
      (part) =>
        part.type === "tool-workspace_read" &&
        part.toolCallId === "read" &&
        part.state === "output-available",
    ),
  );
}

describe("managed read-only children", () => {
  it("reports a child request to the shared task meter even when its counters are missing", async () => {
    const f = fixture();
    const step = completeStep();
    const model = new MockLanguageModelV3({
      doGenerate: async () => ({
        ...step,
        usage: {
          ...step.usage,
          outputTokens: { total: undefined, text: undefined, reasoning: undefined },
        },
      }),
    });
    const settle = vi.fn(() => null);
    const beginRequest = vi.fn(() => ({ reserve: () => 200, settle }));
    const execute = createManagedSubagentExecutor({
      manager: f.manager,
      transcripts: f.transcripts as unknown as DurableTranscriptHistory,
      parentRunId: "parent",
      sessionId: "s",
      provider: "local-llamacpp",
      modelId: "test",
      model,
      maxOutputTokens: 200,
      tokenMeter: { beginRequest },
      onUsage: f.onUsage,
    });
    await execute(input);
    expect(beginRequest).toHaveBeenCalledOnce();
    expect(settle.mock.calls).toEqual([[5, null, true, false]]);
    f.close();
    await f.parent.driver.settled;
  });

  it.each(["error", "content-filter", "length", "other"] as const)(
    "never returns a declared child result when the provider finish is %s",
    async (reason) => {
      const f = fixture();
      const model = new MockLanguageModelV3({
        doGenerate: async () => ({
          ...completeStep(),
          finishReason: { unified: reason, raw: undefined },
        }),
      });
      const execute = createManagedSubagentExecutor({
        manager: f.manager,
        transcripts: f.transcripts as unknown as DurableTranscriptHistory,
        parentRunId: "parent",
        sessionId: "s",
        provider: "local-llamacpp",
        modelId: "test",
        model,
        maxOutputTokens: 200,
        onUsage: f.onUsage,
      });
      await expect(execute(input)).rejects.toThrow("failed");
      expect(f.onUsage).not.toHaveBeenCalled();
      expect(f.transcripts.persist).toHaveBeenCalledOnce();
      expect(f.manager.slots.activeRunIds).toEqual(["parent"]);
      f.close();
      await f.parent.driver.settled;
    },
  );

  it("runs through the shared local slot and durably records child identity and usage", async () => {
    const f = fixture();
    const generate = vi.fn(async () => {
      expect(f.manager.slots.activeCount).toBe(1);
      expect(f.manager.slots.activeRunIds).not.toContain("parent");
      return {
        content: [
          {
            type: "tool-call" as const,
            toolCallId: "done",
            toolName: "declare_complete",
            input: JSON.stringify({ summary: "Parser has a missing branch." }),
          },
        ],
        finishReason: { unified: "tool-calls" as const, raw: undefined },
        usage: {
          inputTokens: { total: 30, noCache: 30, cacheRead: 0, cacheWrite: 0 },
          outputTokens: { total: 10, text: 10, reasoning: 0 },
        },
        warnings: [],
      };
    });
    const model = new MockLanguageModelV3({ doGenerate: generate });
    const execute = createManagedSubagentExecutor({
      manager: f.manager,
      transcripts: f.transcripts as unknown as DurableTranscriptHistory,
      parentRunId: "parent",
      sessionId: "s",
      provider: "local-llamacpp",
      modelId: "test",
      model,
      maxOutputTokens: 200,
      maxContextTokens: 1000,
      onUsage: f.onUsage,
      onProgress: f.onProgress,
    });
    const result = await execute(input);
    expect(result).toMatchObject({
      summary: "Parser has a missing branch.",
      declared: true,
      steps: 1,
      inputTokens: 30,
      outputTokens: 10,
    });
    expect(
      f.onProgress.mock.calls.map(([progress]) => [progress.childRunId, progress.state]),
    ).toEqual([
      [result.childRunId, "running"],
      [result.childRunId, "completed"],
    ]);
    expect(f.manager.record(result.childRunId)!.parentRunId).toBe("parent");
    expect(f.manager.slots.activeRunIds).toEqual(["parent"]);
    expect(f.onUsage).toHaveBeenCalledWith(result);
    await vi.waitFor(() => expect(f.transcripts.persist).toHaveBeenCalledOnce());
    const persisted = f.transcripts.persist.mock.calls[0] as unknown as [
      {
        messages: {
          id: string;
          role: string;
          metadata: { parentRunId: string; lastSeq: number };
        }[];
      },
    ];
    expect(persisted[0].messages[0]!.metadata.parentRunId).toBe("parent");
    expect(persisted[0].messages[0]!.metadata.lastSeq).toBeGreaterThan(0);
    expect(historyFrom(persisted[0].messages)).toEqual([]);
    f.close();
    await f.parent.driver.settled;
    await f.parent.driver.persistenceSettled();
    const messages = f.settled.mock.calls[0]![0];
    expect(messages[0]!.parts.filter((part) => part.type === "data-zoc-activity")).toEqual([
      expect.objectContaining({
        id: result.childRunId,
        data: expect.objectContaining({
          seq: expect.any(Number),
          runId: "parent",
          messageId: "parent_message",
          progress: {
            kind: "subagent",
            childRunId: result.childRunId,
            label: "parser",
            state: "completed",
          },
        }),
      }),
    ]);
  });

  it("rejects an oversized child before any model request and reacquires the parent slot", async () => {
    const f = fixture();
    const generate = vi.fn();
    const execute = createManagedSubagentExecutor({
      manager: f.manager,
      transcripts: f.transcripts as unknown as DurableTranscriptHistory,
      parentRunId: "parent",
      sessionId: "s",
      provider: "local-llamacpp",
      modelId: "test",
      model: new MockLanguageModelV3({ doGenerate: generate }),
      maxOutputTokens: 200,
      maxContextTokens: 1,
      onUsage: f.onUsage,
    });
    await expect(execute(input)).rejects.toThrow("context budget");
    expect(generate).not.toHaveBeenCalled();
    expect(f.manager.slots.activeRunIds).toEqual(["parent"]);
    f.close();
    await f.parent.driver.settled;
  });

  it("never admits a child after a parent checkpoint save fails", async () => {
    const error = new Error("parent checkpoint failed");
    const f = fixture(async () => {
      throw error;
    });
    const generate = vi.fn();
    const execute = createManagedSubagentExecutor({
      manager: f.manager,
      transcripts: f.transcripts as unknown as DurableTranscriptHistory,
      parentRunId: "parent",
      sessionId: "s",
      provider: "local-llamacpp",
      modelId: "test",
      model: new MockLanguageModelV3({ doGenerate: generate }),
      maxOutputTokens: 200,
      onUsage: f.onUsage,
    });
    await expect(execute(input)).rejects.toMatchObject({ name: "AbortError" });
    expect(generate).not.toHaveBeenCalled();
    expect(f.transcripts.checkpoint).not.toHaveBeenCalled();
    expect(f.manager.store.list().map((run) => run.runId)).toEqual(["parent"]);
    f.close();
    await f.parent.driver.settled;
    await expect(f.parent.driver.persistenceSettled()).rejects.toBe(error);
  });

  it("does not start a child when cancellation arrives while the parent checkpoint is saving", async () => {
    let resolveSave!: () => void;
    const checkpoint = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveSave = resolve;
        }),
    );
    const f = fixture(checkpoint);
    const generate = vi.fn();
    const execute = createManagedSubagentExecutor({
      manager: f.manager,
      transcripts: f.transcripts as unknown as DurableTranscriptHistory,
      parentRunId: "parent",
      sessionId: "s",
      provider: "local-llamacpp",
      modelId: "test",
      model: new MockLanguageModelV3({ doGenerate: generate }),
      maxOutputTokens: 200,
      onUsage: f.onUsage,
    });
    const rejected = expect(execute(input)).rejects.toMatchObject({ name: "AbortError" });
    await vi.waitFor(() => expect(checkpoint).toHaveBeenCalledOnce());
    f.parent.driver.cancel();
    resolveSave();
    await rejected;
    expect(generate).not.toHaveBeenCalled();
    expect(f.transcripts.checkpoint).not.toHaveBeenCalled();
    f.close();
    await f.parent.driver.settled;
  });

  it("stops both model loops when saving an intermediate child step fails", async () => {
    const f = fixture();
    const error = new Error("child receipt save failed");
    vi.mocked(f.transcripts.checkpoint).mockImplementation(async (raw) => {
      if (readReceipt(raw.messages)) throw error;
    });
    const generate = vi.fn(async () => readStep());
    const read = vi.fn(async () => ({ ok: true, content: "parser source" }));
    const execute = createManagedSubagentExecutor({
      manager: f.manager,
      transcripts: f.transcripts as unknown as DurableTranscriptHistory,
      parentRunId: "parent",
      sessionId: "s",
      provider: "local-llamacpp",
      modelId: "test",
      model: new MockLanguageModelV3({ doGenerate: generate }),
      maxOutputTokens: 200,
      onUsage: f.onUsage,
    });
    await expect(execute(withRead(read))).rejects.toMatchObject({ name: "AbortError" });
    expect(generate).toHaveBeenCalledOnce();
    expect(read).toHaveBeenCalledOnce();
    expect(f.parent.driver.record.abort.signal.aborted).toBe(true);
    expect(f.onUsage).not.toHaveBeenCalled();
    const child = f.manager.store.list().find((record) => record.parentRunId === "parent")!;
    await expect(f.manager.driver(child.runId)!.persistenceSettled()).rejects.toBe(error);
    expect(readReceipt(f.transcripts.persist.mock.calls[0]![0].messages)).toBe(true);
    f.close();
    await f.parent.driver.settled;
  });

  it("preserves completed read receipts and partial text when a later child provider request fails", async () => {
    const f = fixture();
    const generate = vi
      .fn()
      .mockResolvedValueOnce(readStep())
      .mockRejectedValue(new Error("later provider request failed"));
    const read = vi.fn(async () => ({ ok: true, content: "parser source" }));
    const execute = createManagedSubagentExecutor({
      manager: f.manager,
      transcripts: f.transcripts as unknown as DurableTranscriptHistory,
      parentRunId: "parent",
      sessionId: "s",
      provider: "local-llamacpp",
      modelId: "test",
      model: new MockLanguageModelV3({ doGenerate: generate }),
      maxOutputTokens: 200,
      onUsage: f.onUsage,
    });
    await expect(execute(withRead(read))).rejects.toThrow("before producing a result");
    expect(generate).toHaveBeenCalledTimes(2);
    expect(read).toHaveBeenCalledOnce();
    expect(f.transcripts.checkpoint.mock.calls.some(([input]) => readReceipt(input.messages))).toBe(
      true,
    );
    const final = f.transcripts.persist.mock.calls[0]![0];
    expect(readReceipt(final.messages)).toBe(true);
    expect(final.messages[0]!.parts).toContainEqual(
      expect.objectContaining({ type: "text", text: "The parser was read." }),
    );
    expect(final.messages[0]!.parts).toContainEqual(
      expect.objectContaining({
        type: "data-zoc-run",
        data: expect.objectContaining({ state: "failed" }),
      }),
    );
    f.close();
    await f.parent.driver.settled;
  });

  it("waits for completed child receipts to save before dispatching another model step", async () => {
    const f = fixture();
    let resolveSave!: () => void;
    const save = new Promise<void>((resolve) => {
      resolveSave = resolve;
    });
    f.transcripts.checkpoint.mockImplementation(async ({ messages }) => {
      if (readReceipt(messages)) await save;
    });
    const generate = vi.fn().mockResolvedValueOnce(readStep()).mockResolvedValue(completeStep());
    const read = vi.fn(async () => ({ ok: true, content: "parser source" }));
    const execute = createManagedSubagentExecutor({
      manager: f.manager,
      transcripts: f.transcripts as unknown as DurableTranscriptHistory,
      parentRunId: "parent",
      sessionId: "s",
      provider: "local-llamacpp",
      modelId: "test",
      model: new MockLanguageModelV3({ doGenerate: generate }),
      maxOutputTokens: 200,
      onUsage: f.onUsage,
    });
    const result = execute(withRead(read));
    await vi.waitFor(() =>
      expect(
        f.transcripts.checkpoint.mock.calls.some(([input]) => readReceipt(input.messages)),
      ).toBe(true),
    );
    expect(generate).toHaveBeenCalledOnce();
    expect(read).toHaveBeenCalledOnce();
    resolveSave();
    expect(await result).toMatchObject({ declared: true, summary: "Parser reviewed.", steps: 2 });
    expect(generate).toHaveBeenCalledTimes(2);
    const final = f.transcripts.persist.mock.calls[0]![0].messages[0]!;
    expect(final.parts.filter((part) => part.type === "tool-workspace_read")).toHaveLength(1);
    expect(final.parts.find((part) => part.type === "tool-declare_complete")).toMatchObject({
      state: "output-available",
    });
    f.close();
    await f.parent.driver.settled;
  });

  it("keeps separate step receipts when a provider reuses a tool call id", async () => {
    const f = fixture();
    const second = readStep();
    second.content[1] = {
      type: "tool-call",
      toolCallId: "read",
      toolName: "workspace_read",
      input: JSON.stringify({ path: "other.ts" }),
    };
    const generate = vi
      .fn()
      .mockResolvedValueOnce(readStep())
      .mockResolvedValueOnce(second)
      .mockResolvedValue(completeStep());
    const read = vi.fn(async ({ path }: { path: string }) => ({ ok: true, content: path }));
    const execute = createManagedSubagentExecutor({
      manager: f.manager,
      transcripts: f.transcripts as unknown as DurableTranscriptHistory,
      parentRunId: "parent",
      sessionId: "s",
      provider: "local-llamacpp",
      modelId: "test",
      model: new MockLanguageModelV3({ doGenerate: generate }),
      maxOutputTokens: 200,
      onUsage: f.onUsage,
    });
    await execute(withRead(read));
    const final = f.transcripts.persist.mock.calls[0]![0].messages[0]!;
    expect(final.parts.filter((part) => part.type === "tool-workspace_read")).toMatchObject([
      { input: { path: "parser.ts" }, output: { content: "parser.ts" }, state: "output-available" },
      { input: { path: "other.ts" }, output: { content: "other.ts" }, state: "output-available" },
    ]);
    expect(read).toHaveBeenCalledTimes(2);
    f.close();
    await f.parent.driver.settled;
  });

  it("checkpoints child tool failures as settled error receipts before continuing", async () => {
    const f = fixture();
    const generate = vi.fn().mockResolvedValueOnce(readStep()).mockResolvedValue(completeStep());
    const read = vi.fn(async () => {
      throw new Error("reader closed");
    });
    const execute = createManagedSubagentExecutor({
      manager: f.manager,
      transcripts: f.transcripts as unknown as DurableTranscriptHistory,
      parentRunId: "parent",
      sessionId: "s",
      provider: "local-llamacpp",
      modelId: "test",
      model: new MockLanguageModelV3({ doGenerate: generate }),
      maxOutputTokens: 200,
      onUsage: f.onUsage,
    });
    await execute(withRead(read));
    expect(
      f.transcripts.checkpoint.mock.calls.some(([input]) =>
        input.messages.some((message) =>
          message.parts.some(
            (part) =>
              part.type === "tool-workspace_read" &&
              part.state === "output-error" &&
              part.errorText === "reader closed",
          ),
        ),
      ),
    ).toBe(true);
    expect(read).toHaveBeenCalledOnce();
    f.close();
    await f.parent.driver.settled;
  });
});
