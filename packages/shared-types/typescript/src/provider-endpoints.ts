/** Saved API base URLs and credential scopes shared by Settings and the runtime. */
export const BUILTIN_PROVIDER_ENDPOINTS: Readonly<Record<string, string | undefined>> = Object.freeze({
  openai: "https://api.openai.com/v1",
  "google-ai-studio": "https://generativelanguage.googleapis.com/v1beta/openai",
  groq: "https://api.groq.com/openai/v1",
  xai: "https://api.x.ai/v1",
  anthropic: "https://api.anthropic.com/v1",
});

export function builtinProviderEndpoint(provider: string): string | undefined {
  return Object.hasOwn(BUILTIN_PROVIDER_ENDPOINTS, provider)
    ? BUILTIN_PROVIDER_ENDPOINTS[provider]
    : undefined;
}

export function normalizeProviderEndpoint(raw: string): string | null {
  try {
    const url = new URL(raw.trim());
    const loopback = ["127.0.0.1", "[::1]", "localhost"].includes(url.hostname);
    if (
      (url.protocol !== "https:" && !(url.protocol === "http:" && loopback)) ||
      url.username ||
      url.password ||
      url.search ||
      url.hash
    )
      return null;
    const endpoint = `${url.origin}${url.pathname.replace(/\/+$/u, "")}`;
    return endpoint.length <= 2048 ? endpoint : null;
  } catch {
    return null;
  }
}

export function legacyProviderKeyName(provider: string): string {
  return `provider.${provider}.api_key`;
}

export async function endpointProviderKeyName(provider: string, endpoint: string): Promise<string> {
  if (endpoint === builtinProviderEndpoint(provider)) return legacyProviderKeyName(provider);
  const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(endpoint));
  const digest = Array.from(new Uint8Array(bytes), (byte) => byte.toString(16).padStart(2, "0")).join(
    "",
  );
  return `provider.${provider}.endpoint-${digest}.api_key`;
}
