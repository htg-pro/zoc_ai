/**
 * The runtime's own tool catalogue — `GET /v1/tools`.
 *
 * Agent_Runtime composes a tool registry per Run (`apps/agent-runtime/src/tools/registry.ts`) and
 * exposes the descriptor list at this route, which is the only honest source for "what can the model
 * call": the names are decided in that process, not in this one. `features/chat/transcript-model.ts`
 * already notes this route as "the durable answer" for a tool's kind, and this is the client for it.
 *
 * Same endpoint resolution and auth headers as `lib/mcp-client.ts`, and the same failure posture:
 * throws, so the caller can say the runtime did not answer rather than drawing an empty list as if the
 * agent had no tools.
 */

import { resolveRuntimeEndpoint, runtimeAuthHeaders } from "./runtime-endpoint";

export interface ToolDescriptorSummary {
  name: string;
  /** The registry's own taxonomy — `read`, `write`, `execute`, and the control kinds. */
  kind: string;
  description: string;
  /** True when the permission gate wraps this tool's execution. */
  gated: boolean;
}

export async function fetchToolCatalogue(): Promise<ToolDescriptorSummary[]> {
  const runtime = await resolveRuntimeEndpoint();
  const response = await fetch(`${runtime.baseUrl}/v1/tools`, {
    headers: runtimeAuthHeaders(runtime),
  });
  if (!response.ok) throw new Error(`GET /v1/tools failed with ${String(response.status)}`);
  const body = (await response.json()) as { tools?: unknown };
  return Array.isArray(body.tools) ? (body.tools as ToolDescriptorSummary[]) : [];
}
