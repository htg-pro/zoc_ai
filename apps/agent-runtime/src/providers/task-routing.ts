/**
 * Task class → model, by policy — ui-rebuild UR10.2, UR10.4, UR10.6, task 11.8.
 *
 * Feature: zoc-agent-chat-rebuild, ui-rebuild task 11.8 (UR10.2, UR10.4, UR10.6).
 *
 * The user story is "a small fast model handles summaries and commit messages
 * while a large one does the reasoning, without managing that by hand". This
 * module is the "without managing that by hand" part, and nothing else: it is
 * pure, it reaches for no credential and no network, and it answers one question
 * — given the model the user selected, which model should run *this* class of
 * work.
 *
 * **Why not `ModelRoutingPolicy`.** That type (`registry.ts`) is an ordered
 * *fallback* chain: candidates for the same job, tried in turn when one is
 * unavailable. A task class is the orthogonal axis — a different job, at the same
 * moment, with both models healthy. Folding one into the other would make
 * `resolveModel` need to know what it is being called for, and it deliberately
 * does not. So the two compose instead: this module picks the model, `resolveModel`
 * still owns reaching it, and the chain still owns what happens when that fails.
 *
 * **Three rules, and each is a refusal to be clever.**
 *
 * 1. A pin wins (UR10.4). An automatic choice the user cannot correct is worse
 *    than no automation, so 11.9's per-Session override enters here and nowhere
 *    else. {@link TaskRoutingInputs.pins} is that seam; until 11.9 fills it every
 *    caller passes nothing and the rules below decide.
 * 2. `reasoning` is always the user's selection. The whole value of the surface's
 *    model picker is that the thinking happens on the model it names; substituting
 *    something cheaper there would be answering a question the user did not ask.
 *    Only an explicit pin may move it.
 * 3. An auxiliary class may move, but never off the provider it is already on, and
 *    never to a model that is dearer or has a smaller window than the selection.
 *
 * **Why the provider is fixed.** Two reasons that both bite. A cross-provider hop
 * needs a second credential, so the "cheaper" choice would fail closed on most
 * installs — and a Session running on `local-llamacpp` would start posting the
 * transcript it is summarising to a cloud endpoint, which is the one thing local
 * mode exists to prevent. The rule is therefore stated as a monotonic one:
 * routing never *widens* egress. A local selection stays local even against a
 * pin; a cloud selection may be pinned to a local model, because that narrows.
 *
 * That also gives UR10.6 for free. Local models carry no price row, so a local
 * Session finds no cheaper candidate and every class routes to the one resident
 * model: single-model behaviour, unchanged, as the default.
 */

import { contextWindowFor, modelCatalogue } from "./models.ts";
import { outputPricePerMTok } from "./pricing.ts";
import { cloudProviderEndpoint, isLocalProvider, type ModelRef } from "./registry.ts";
import { builtinProviderEndpoint } from "@zoc-studio/shared-types/provider-endpoints";

/**
 * The classes UR10.2 names as the minimum. Not open-ended on purpose: each member
 * has exactly one call site in the runtime, and a class with no caller is a
 * policy nobody can audit.
 */
export type TaskClass = "reasoning" | "summarisation" | "commit-message";

export const TASK_CLASSES: readonly TaskClass[] = Object.freeze([
  "reasoning",
  "summarisation",
  "commit-message",
]);

/** Why this model, in the words UR10.3's surface shows. */
export type RoutingReason = "pinned" | "selected" | "cheaper-on-provider";

export interface TaskRoute {
  readonly taskClass: TaskClass;
  readonly model: ModelRef;
  readonly reason: RoutingReason;
}

export interface TaskRoutingInputs {
  /** The model the Session is configured to use. */
  readonly selected: ModelRef;
  /** Per-class overrides (UR10.4). Absent classes fall through to the rules. */
  readonly pins?: Readonly<Partial<Record<TaskClass, ModelRef>>>;
}

export function routeTask(taskClass: TaskClass, inputs: TaskRoutingInputs): TaskRoute {
  const { selected } = inputs;
  const pinned = inputs.pins?.[taskClass];
  if (pinned !== undefined) {
    const candidate = pinned.provider === selected.provider && pinned.baseUrl == null &&
      selected.baseUrl != null ? { ...pinned, baseUrl: selected.baseUrl } : pinned;
    if (!widensEgress(selected, candidate)) {
      return { taskClass, model: candidate, reason: "pinned" };
    }
  }
  if (taskClass === "reasoning") return { taskClass, model: selected, reason: "selected" };

  const cheaper = cheapestOnProvider(selected);
  return cheaper === null
    ? { taskClass, model: selected, reason: "selected" }
    : { taskClass, model: cheaper, reason: "cheaper-on-provider" };
}

/** True when the candidate would send off a machine the selection never leaves. */
function widensEgress(selected: ModelRef, candidate: ModelRef): boolean {
  if (isLocalProvider(candidate.provider)) return false;
  return (
    isLocalProvider(selected.provider) ||
    (candidate.provider === selected.provider &&
      cloudProviderEndpoint(candidate) !== cloudProviderEndpoint(selected))
  );
}

/**
 * The cheapest catalogue model on the selection's own provider that is strictly
 * cheaper to write than the selection and has at least its context window, or
 * null when no row qualifies.
 *
 * The window floor is not tidiness: the summariser's input is the part of the
 * transcript being folded, so a model with a smaller window would fail on exactly
 * the long Sessions the fold exists for. Ties keep the earlier catalogue row, so
 * the choice is deterministic and a test can name it.
 */
function cheapestOnProvider(selected: ModelRef): ModelRef | null {
  const selectedPrice = outputPricePerMTok(selected.provider, selected.modelId);
  if (selectedPrice === null) return null;
  if (cloudProviderEndpoint(selected) !== builtinProviderEndpoint(selected.provider)) return null;
  const floor = contextWindowFor(selected);

  let best: { readonly modelId: string; readonly price: number } | null = null;
  for (const spec of modelCatalogue(selected.provider)) {
    if (spec.modelId === selected.modelId) continue;
    if (spec.contextWindow < floor) continue;
    const price = outputPricePerMTok(spec.provider, spec.modelId);
    if (price === null || price >= selectedPrice) continue;
    if (best === null || price < best.price) best = { modelId: spec.modelId, price };
  }
  return best === null ? null : { ...selected, modelId: best.modelId };
}
