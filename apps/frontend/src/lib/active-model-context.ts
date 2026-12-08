import { LOCAL_PROVIDER_ID, getProvider, wireProviderId } from "./providers";
import { useApp } from "./store";

/** Model-selection fields accepted by the editor completion and inline-edit routes. */
export interface ActiveModelRequestContext {
  provider: string | null;
  model: string | null;
  baseUrl: string | null;
}

/**
 * Resolve the currently selected editor model at request time.
 *
 * Local llama.cpp requests use the supervised server URL from the app store;
 * cloud requests use the configured provider URL. Reading lazily avoids a stale
 * selection when a user changes models while an editor is already mounted.
 *
 * **No credential (task 26.3, R14.2).** This used to return the keychain-backed
 * `apiKey` alongside the selection, and both consumers then had to name their
 * body fields one by one to keep it off the wire — `completions-client.ts` and
 * `inline-edit-client.ts` each carry a comment saying so. R7.8 puts key
 * resolution inside the runtime, so the field had no remaining reader and its
 * only effect was to hand every caller a value it had to remember not to send.
 * Dropping it from the type is what makes that impossible rather than merely
 * discouraged.
 */
export async function resolveActiveModelRequestContext(): Promise<ActiveModelRequestContext> {
  const state = useApp.getState();
  const provider = state.selectedModel.provider?.trim() || null;
  const model = state.selectedModel.model?.trim() || null;

  if (!provider || provider === "mock") {
    return { provider, model, baseUrl: null };
  }
  if (provider === LOCAL_PROVIDER_ID) {
    // Translated on the way out, not stored translated — see `wireProviderId`.
    return {
      provider: wireProviderId(provider),
      model,
      baseUrl: state.llamaCppStatus?.base_url ?? null,
    };
  }

  return { provider, model, baseUrl: getProvider(provider)?.baseUrl ?? null };
}

/**
 * The active Session's pinned background model, ready for the wire — ui-rebuild UR10.4.
 *
 * Here rather than in each caller because it is the same read as above and has the same trap: the
 * renderer's local provider id is not the runtime's, and a pin the runtime cannot resolve fails the
 * auxiliary call outright instead of falling back to the policy's own choice.
 *
 * `null` for a Session on Automatic, which is most of them — and the value must then be *omitted*
 * from the request rather than filled in from the selection, or the policy reads a pin the user never
 * set and stops looking for a cheaper model.
 */
export function activeSessionModelPin(): { provider: string; modelId: string; baseUrl?: string } | null {
  const state = useApp.getState();
  const pin = state.modelPins[state.activeSessionId];
  if (pin === undefined) return null;
  const baseUrl = getProvider(pin.provider)?.baseUrl;
  return {
    provider: wireProviderId(pin.provider),
    modelId: pin.modelId,
    ...(baseUrl === undefined ? {} : { baseUrl }),
  };
}
