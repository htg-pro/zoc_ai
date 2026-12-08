import { hasSavedProvider } from "@/lib/providers";
import { normalizeProviderEndpoint } from "@zoc-studio/shared-types/provider-endpoints";

export { normalizeProviderEndpoint as providerUrl };

const STORAGE_KEY = "zoc-studio.pending-provider.v1";
const DRAFT_ID = /^custom-[a-z0-9-]{1,48}-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u;

export interface PendingProvider {
  id: string;
  name: string;
  baseUrl: string;
  models: string;
}

function readPending(): PendingProvider | null {
  const raw = localStorage.getItem(STORAGE_KEY);
  if (raw === null) return null;
  const draft = JSON.parse(raw) as Partial<PendingProvider> | null;
  if (
    !draft ||
    typeof draft.id !== "string" ||
    !DRAFT_ID.test(draft.id) ||
    typeof draft.name !== "string" ||
    typeof draft.baseUrl !== "string" ||
    typeof draft.models !== "string"
  ) {
    throw new Error("Saved provider draft is unreadable.");
  }
  return { id: draft.id, name: draft.name, baseUrl: draft.baseUrl, models: draft.models };
}

export function recoverPendingProvider(): PendingProvider | null {
  const draft = readPending();
  return draft && !hasSavedProvider(draft.id) ? draft : null;
}

export function stagePendingProvider({ id, name, baseUrl, models }: PendingProvider): void {
  if (!DRAFT_ID.test(id) || normalizeProviderEndpoint(baseUrl) === null) {
    throw new Error("Provider draft identity or URL is invalid.");
  }
  const active = recoverPendingProvider();
  if (hasSavedProvider(id) || (active && (active.id !== id || active.baseUrl !== baseUrl))) {
    throw new Error("Finish or discard the pending provider first.");
  }
  // Explicit fields keep the credential out of the recovery record.
  localStorage.setItem(STORAGE_KEY, JSON.stringify({ id, name, baseUrl, models }));
}

export function finishPendingProvider(id: string): void {
  if (readPending()?.id === id) localStorage.removeItem(STORAGE_KEY);
}
