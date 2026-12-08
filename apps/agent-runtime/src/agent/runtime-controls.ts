/** Feature: zoc-agent-chat-rebuild, R15.6, R16.1, R16.3, task 21. */
import { wrapLanguageModel, type LanguageModel, type LanguageModelMiddleware } from "ai";
import type { RuntimeRunOptions } from "@zoc-studio/shared-types";

import { HttpError } from "../http/errors.ts";
import { estimateTokens } from "./compaction.ts";

export class RuntimeBudgetExceeded extends Error {
  readonly budget: "output" | "steps" | "duration" | "context" | "tokens";

  constructor(budget: RuntimeBudgetExceeded["budget"]) {
    super(`The run reached its ${budget} budget.`);
    this.budget = budget;
    this.name = "RuntimeBudgetExceeded";
  }
}

/** Only adapters with an equivalent setting receive provider-specific controls. */
export type RunProviderOptions = Record<string, Record<string, string | number | boolean>>;

export function providerOptionsFor(
  request: RuntimeRunOptions,
  provider: string,
): RunProviderOptions | undefined {
  const local = provider === "local-llamacpp";
  const sampling = request.sampling;
  if (!local && (sampling?.topK != null || sampling?.repeatPenalty != null)) {
    throw HttpError.unprocessable(
      "This provider does not support the requested local sampling controls.",
      "sampling.topK and sampling.repeatPenalty require local-llamacpp",
    );
  }
  if (
    request.reasoningEffort != null &&
    !["local-llamacpp", "openai", "groq", "xai"].includes(provider)
  ) {
    throw HttpError.unprocessable(
      "This provider does not support the requested reasoning effort control.",
      "reasoningEffort is not supported by this adapter",
    );
  }
  const options = {
    ...(local && sampling?.topK != null ? { top_k: sampling.topK } : {}),
    ...(local && sampling?.repeatPenalty != null ? { repeat_penalty: sampling.repeatPenalty } : {}),
    ...(request.reasoningEffort == null ? {} : { reasoningEffort: request.reasoningEffort }),
  };
  return Object.keys(options).length === 0 ? undefined : { [provider]: options };
}

/** Recompute the remaining cumulative allowance before every provider dispatch/retry. */
export function limitModelOutput(
  model: LanguageModel,
  remaining: () => number,
  maxContextTokens?: number | null,
): LanguageModel {
  if (typeof model === "string" || model.specificationVersion !== "v3") {
    throw HttpError.unprocessable("This model adapter cannot enforce a cumulative output budget.");
  }
  const middleware: LanguageModelMiddleware = {
    specificationVersion: "v3",
    transformParams: async ({ params }) => {
      if (
        maxContextTokens != null &&
        estimateTokens(JSON.stringify({ prompt: params.prompt, tools: params.tools })) >
          maxContextTokens
      )
        throw new RuntimeBudgetExceeded("context");
      const allowance = Math.floor(remaining());
      if (allowance <= 0) throw new RuntimeBudgetExceeded("output");
      if (!Number.isFinite(allowance)) return params;
      return {
        ...params,
        maxOutputTokens: Math.min(params.maxOutputTokens ?? allowance, allowance),
      };
    },
  };
  return wrapLanguageModel({ model, middleware });
}
