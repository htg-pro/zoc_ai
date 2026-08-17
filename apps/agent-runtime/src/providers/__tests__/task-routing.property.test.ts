/**
 * `[Guard]` The task-class routing policy — ui-rebuild UR10.2, UR10.4, UR10.6, task 11.8.
 *
 * Feature: zoc-agent-chat-rebuild, ui-rebuild task 11.8 (UR10.2, UR10.4, UR10.6).
 *
 * Four properties, each the negative of a way automatic routing goes wrong:
 *
 *   1. Routing never widens egress — a local Session's auxiliary work stays local,
 *      pin or no pin. This is the one that would leak a workspace transcript.
 *   2. The reasoning class is never substituted. The model picker means what it says.
 *   3. An auxiliary class never leaves the selection's provider on its own, so no
 *      second credential is ever required by an automatic choice.
 *   4. A substitution is never dearer and never has a smaller window than the
 *      selection.
 *
 * The arbitraries draw from the real catalogue rather than invented refs, because
 * every rule above is stated in terms of the catalogue's own prices and windows —
 * a fake row would let the properties pass over a table that does not exist.
 */

import { describe, expect, it } from "vitest";
import fc from "fast-check";

import { MODELS, contextWindowFor } from "../models.ts";
import { outputPricePerMTok } from "../pricing.ts";
import { isLocalProvider, type ModelRef } from "../registry.ts";
import { TASK_CLASSES, routeTask, type TaskClass } from "../task-routing.ts";

const catalogueRef = (): fc.Arbitrary<ModelRef> =>
  fc.constantFrom(...MODELS).map((spec) => ({ provider: spec.provider, modelId: spec.modelId }));

/** A locally-served model: no catalogue row, no price, whatever is on disk. */
const localRef = (): fc.Arbitrary<ModelRef> =>
  fc
    .constantFrom("qwen2.5-coder-7b-instruct-q4_k_m.gguf", "llama-3.2-3b.gguf", "phi-4.gguf")
    .map((modelId) => ({ provider: "local-llamacpp", modelId }));

const anyRef = (): fc.Arbitrary<ModelRef> => fc.oneof(catalogueRef(), localRef());

const taskClass = (): fc.Arbitrary<TaskClass> => fc.constantFrom(...TASK_CLASSES);

const RUNS = { numRuns: 300 } as const;

describe("Property: task routing never widens egress (UR10.2)", () => {
  it("keeps a local selection local for every class, even against a cloud pin", () => {
    fc.assert(
      fc.property(taskClass(), localRef(), catalogueRef(), (cls, selected, cloudPin) => {
        const route = routeTask(cls, { selected, pins: { [cls]: cloudPin } });
        expect(isLocalProvider(route.model.provider)).toBe(true);
        // Unchanged, not merely local: the resident model is the only one there is.
        expect(route.model).toEqual(selected);
        expect(route.reason).toBe("selected");
      }),
      RUNS,
    );
  });

  it("honours a pin that narrows egress — cloud selection, local pin", () => {
    fc.assert(
      fc.property(taskClass(), catalogueRef(), localRef(), (cls, selected, localPin) => {
        const route = routeTask(cls, { selected, pins: { [cls]: localPin } });
        expect(route.model).toEqual(localPin);
        expect(route.reason).toBe("pinned");
      }),
      RUNS,
    );
  });
});

describe("Property: the reasoning loop runs on the selected model (UR10.2)", () => {
  it("never substitutes reasoning, whatever the auxiliary classes are pinned to", () => {
    fc.assert(
      fc.property(anyRef(), anyRef(), anyRef(), (selected, summaryPin, commitPin) => {
        const route = routeTask("reasoning", {
          selected,
          pins: { summarisation: summaryPin, "commit-message": commitPin },
        });
        expect(route.model).toEqual(selected);
        expect(route.reason).toBe("selected");
      }),
      RUNS,
    );
  });
});

describe("Property: an auxiliary class stays on its provider and never costs more", () => {
  it("routes summaries and commit messages within one provider", () => {
    fc.assert(
      fc.property(
        fc.constantFrom<TaskClass>("summarisation", "commit-message"),
        anyRef(),
        (cls, selected) => {
          const route = routeTask(cls, { selected });
          expect(route.model.provider).toBe(selected.provider);
        },
      ),
      RUNS,
    );
  });

  it("only substitutes a strictly cheaper model with at least the same window", () => {
    fc.assert(
      fc.property(
        fc.constantFrom<TaskClass>("summarisation", "commit-message"),
        anyRef(),
        (cls, selected) => {
          const route = routeTask(cls, { selected });
          if (route.reason !== "cheaper-on-provider") {
            expect(route.model).toEqual(selected);
            return;
          }
          const before = outputPricePerMTok(selected.provider, selected.modelId);
          const after = outputPricePerMTok(route.model.provider, route.model.modelId);
          expect(before).not.toBeNull();
          expect(after).not.toBeNull();
          expect(after as number).toBeLessThan(before as number);
          expect(contextWindowFor(route.model)).toBeGreaterThanOrEqual(contextWindowFor(selected));
        },
      ),
      RUNS,
    );
  });

  it("picks the cheapest qualifying row, not merely a cheaper one", () => {
    // Named rather than generated: a property that recomputes the answer the same
    // way the implementation does would pass over any consistent mistake.
    expect(routeTask("summarisation", { selected: ref("anthropic", "claude-opus-5") })).toEqual({
      taskClass: "summarisation",
      model: { provider: "anthropic", modelId: "claude-haiku-4-5-20251001" },
      reason: "cheaper-on-provider",
    });
    expect(routeTask("commit-message", { selected: ref("openai", "gpt-4o") }).model.modelId).toBe(
      "gpt-4o-mini",
    );
    // Already the cheapest on its provider: nothing to move to.
    expect(routeTask("summarisation", { selected: ref("openai", "gpt-4o-mini") }).reason).toBe(
      "selected",
    );
    // `grok-2-vision-latest` has a 32k window and both siblings cost the same, so no
    // substitution qualifies — this is the case a "cheapest by price alone" rule
    // would get wrong.
    expect(routeTask("summarisation", { selected: ref("xai", "grok-2-latest") }).reason).toBe(
      "selected",
    );
  });
});

function ref(provider: string, modelId: string): ModelRef {
  return { provider, modelId };
}
