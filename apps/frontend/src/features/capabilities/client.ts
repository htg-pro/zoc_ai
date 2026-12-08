import { resolveRuntimeEndpoint, runtimeAuthHeaders } from "@/lib/runtime-endpoint";
import { capabilityById, type ServiceVerification } from "./registry";

/** A successful health check alone cannot advertise product actions. */
export async function readRuntimeCapabilities(signal?: AbortSignal): Promise<ServiceVerification> {
  try {
    const endpoint = await resolveRuntimeEndpoint(signal);
    const response = await fetch(`${endpoint.baseUrl}/v1/capabilities`, {
      signal,
      headers: runtimeAuthHeaders(endpoint),
    });
    if (!response.ok) throw new Error(`Capability discovery failed (HTTP ${response.status}).`);
    const value: unknown = await response.json();
    if (!value || typeof value !== "object")
      throw new Error("The runtime returned an invalid capability registry.");
    const record = value as Record<string, unknown>;
    if (
      record.status !== "ready" ||
      typeof record.verifiedBy !== "string" ||
      !record.verifiedBy.trim() ||
      !Array.isArray(record.supportedActions)
    )
      throw new Error("Runtime capabilities have not been verified.");
    const supportedActions = record.supportedActions.flatMap((id) =>
      typeof id === "string" && capabilityById(id) ? [capabilityById(id)!.id] : [],
    );
    return { status: "ready", verifiedBy: record.verifiedBy, supportedActions };
  } catch (error) {
    signal?.throwIfAborted();
    return {
      status: "unavailable",
      reason: error instanceof Error ? error.message : "The agent runtime is unavailable.",
    };
  }
}
