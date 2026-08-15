/**
 * Rebuild applied-plan receipts from the transcript — zoc-agent-chat-rebuild UR7.1, UR7.2.
 *
 * Feature: zoc-agent-chat-rebuild, task 18.2 (UR7.1, UR7.2).
 *
 * `workspace_apply_hunks` is the only mutation tool. Its settled output already carries the
 * checkpoint, applied paths, and (when available) the local provenance record; keeping the reducer
 * here means live streams and restored transcripts use the same source of truth. The renderer never
 * invents a receipt from a plan alone.
 */

import type { PlanPart } from "@zoc-studio/shared-types";
import type { ZocUIMessage } from "../wire/ui-message";
import { applyReceiptOf, type ApplyOutcome, type ApplyReceipt } from "./apply-receipt";

const APPLY_TOOL = "workspace_apply_hunks";

function recordOf(value: unknown): Record<string, unknown> | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

function stringOf(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function parsedValue(value: unknown): unknown {
  if (typeof value !== "string") return value;
  try {
    return JSON.parse(value) as unknown;
  } catch {
    return null;
  }
}

function outcomeOf(
  part: Record<string, unknown>,
): { planId: string; outcome: ApplyOutcome } | null {
  const input = recordOf(parsedValue(part.input));
  const output = recordOf(parsedValue(part.output));
  const planId = stringOf(output?.planId) ?? stringOf(input?.planId);
  if (planId === undefined) return null;

  const applied = Array.isArray(output?.applied) ? output.applied : [];
  const appliedPaths = applied.flatMap((entry) => {
    const path = stringOf(recordOf(entry)?.path);
    return path === undefined ? [] : [path];
  });

  const failed = output?.ok === false;
  const rawError = recordOf(part.error);
  const error =
    failed || part.state === "output-error"
      ? {
          code: stringOf(output?.code) ?? stringOf(rawError?.code) ?? "apply_failed",
          message:
            stringOf(output?.message) ??
            stringOf(rawError?.message) ??
            stringOf(part.errorText) ??
            "The workspace apply failed.",
        }
      : null;

  const checkpointId =
    typeof output?.checkpointId === "string" && output.checkpointId.length > 0
      ? output.checkpointId
      : typeof output?.checkpoint_id === "string" && output.checkpoint_id.length > 0
        ? output.checkpoint_id
        : null;
  return {
    planId,
    outcome: {
      checkpointId,
      appliedPaths,
      error,
    },
  };
}

/** Return the latest settled apply receipt for every plan represented in these messages. */
export function receiptsOfMessages(
  messages: readonly ZocUIMessage[],
): ReadonlyMap<string, ApplyReceipt> {
  const plans = new Map<string, PlanPart>();
  for (const message of messages) {
    for (const part of message.parts) {
      if (part.type === "data-zoc-plan") plans.set(part.data.planId, part.data);
    }
  }

  const receipts = new Map<string, ApplyReceipt>();
  for (const message of messages) {
    for (const part of message.parts) {
      const raw = part as unknown as Record<string, unknown>;
      const rawType = typeof raw.type === "string" ? raw.type : "";
      const toolName =
        stringOf(raw.toolName) ??
        (rawType.startsWith("tool-") ? rawType.slice("tool-".length) : rawType);
      if (
        toolName !== APPLY_TOOL ||
        !["output-available", "output-error", "output-denied"].includes(String(raw.state))
      ) {
        continue;
      }
      const parsed = outcomeOf(raw);
      if (parsed === null) continue;
      const plan = plans.get(parsed.planId);
      if (plan === undefined) continue;
      const output = recordOf(parsedValue(raw.output));
      const provenance = output?.provenance;
      receipts.set(
        parsed.planId,
        applyReceiptOf(
          plan,
          parsed.outcome,
          provenance === null || provenance === undefined
            ? null
            : (provenance as ApplyReceipt["provenance"]),
        ),
      );
    }
  }
  return receipts;
}
