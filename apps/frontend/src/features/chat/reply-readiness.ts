/**
 * Share readiness between rendered controls and imperative reply/retry actions.
 * Feature: zoc-agent-chat-rebuild — R3.5, selected-model readiness before run admission.
 */
import { isLive, type AgentChatData } from "@/screens/agent-chat-store";
import { selectedModelAvailability } from "@/lib/model-availability";
import type { LlamaCppStatus } from "@/lib/tauri-bridge";

export function replyBlockedReason(
  state: AgentChatData,
  status: LlamaCppStatus | null,
  readOnly: boolean,
): string | null {
  if (readOnly) return "This window is watching a shared session — it cannot send.";
  if (state.restoration) return "Read the saved session successfully before sending.";
  if (isLive(state)) return null;
  if (!state.model) return "Select a model to run.";
  return selectedModelAvailability(state.model, status)?.kind === "ready"
    ? null
    : "The selected model is not ready yet.";
}
