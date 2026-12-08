/**
 * MCP control client (Part 4, §4.1). The Workspace_Services process owns
 * server connections, while Agent_Runtime owns the registry and permission
 * gate. This client therefore resolves the runtime endpoint and sends its
 * bearer token; it does not call the Python service directly.
 */
import { resolveRuntimeEndpoint, runtimeAuthHeaders } from "./runtime-endpoint";

export type McpRuntimeStatus = "running" | "stopped" | "error";

export interface McpServerStatus {
  id: string;
  transport: "stdio" | "sse" | "http";
  scope: "user" | "workspace";
  command: string | null;
  args: string[];
  env: Record<string, string>;
  url: string | null;
  disabled: boolean;
  autoApprove: string[];
  status: McpRuntimeStatus;
  errorReason: string | null;
  tools: McpToolStatus[];
}

export interface McpToolStatus {
  name: string;
  sourceName: string;
  serverId: string;
  bareName: string;
  description: string | null;
  inputSchema: Record<string, unknown>;
  enabled: boolean;
  capability: "read" | "execute";
}

export type McpTestOutcome =
  | { outcome: "success"; toolCount: number; bareNames: string[] }
  | { outcome: "validation-failure"; reason: string }
  | { outcome: "unsupported"; transport: string }
  | { outcome: "failure"; reason: string };

async function runtimeRequest(path: string, init: RequestInit = {}): Promise<Response> {
  const runtime = await resolveRuntimeEndpoint();
  const headers = new Headers(init.headers);
  for (const [key, value] of Object.entries(runtimeAuthHeaders(runtime))) headers.set(key, value);
  return fetch(`${runtime.baseUrl}/v1/mcp${path}`, { ...init, headers });
}

/**
 * The last `GET /v1/mcp/servers` answer, and the request that is fetching one.
 *
 * ## Why this endpoint of all of them gets a cache
 *
 * `overview-loader.ts` left the warning that made this necessary: *"this GET runs a full
 * `control.refresh()`, which reconciles peers. Acceptable once on mount; do not put it behind a timer
 * without a cache."* It then went behind a timer without one — `shell/connections.ts` reads it every
 * 10 s for the status bar's popover — so the app was reconciling every configured MCP server six times
 * a minute for a dot nobody was looking at, and twice in the same instant on every start, because the
 * Overview load and the first connections pass both fire on mount.
 *
 * Two mechanisms, and they answer different problems:
 *
 *   - **Single-flight** (`inFlight`) is unconditional. Two callers overlapping in time must never
 *     produce two reconciliations, whatever age either of them would accept.
 *   - **`maxAgeMs`** is the caller's own judgement, defaulted to *fresh* deliberately. A settings page
 *     that just wrote a config file needs the truth; a background sampler does not. Making the strict
 *     answer the default means a new caller cannot silently inherit a stale one.
 */
let cached: { at: number; servers: McpServerStatus[] } | null = null;
let inFlight: Promise<McpServerStatus[]> | null = null;

/** What a background poller should pass — see `shell/connections.ts`. */
export const MCP_BACKGROUND_MAX_AGE_MS = 30_000;

/**
 * GET /v1/mcp/servers — live runtime state for every configured server.
 *
 * `maxAgeMs` is how old an answer the caller will take; the default of `0` means "make the request".
 * Concurrent calls share one request regardless.
 */
export async function fetchMcpServers(maxAgeMs = 0): Promise<McpServerStatus[]> {
  /* Strictly `<`, not `<=`, and the test that failed on it is in `shell/__tests__/sampling-cost.test.ts`:
   * with `<=` a `maxAgeMs` of 0 is satisfied by a cache written in the same millisecond, so a settings
   * page that opened right after a background poll would be served the poll's answer — the one case the
   * default is meant to rule out. */
  if (cached !== null && Date.now() - cached.at < maxAgeMs) return cached.servers;
  // A caller that wants fresher than the in-flight request would still rather wait for it than start a
  // second reconciliation of the same servers.
  inFlight ??= requestMcpServers().finally(() => {
    inFlight = null;
  });
  return inFlight;
}

async function requestMcpServers(): Promise<McpServerStatus[]> {
  const res = await runtimeRequest("/servers");
  if (!res.ok) throw new Error(`mcp servers request failed: ${res.status}`);
  const body = (await res.json()) as { servers?: McpServerStatus[] };
  const servers = body.servers ?? [];
  cached = { at: Date.now(), servers };
  return servers;
}

/** Drop the cache — for a write that changes what the next read must return, and for tests. */
export function invalidateMcpServers(): void {
  cached = null;
}

/** POST /v1/mcp/reload — recompute config and apply lifecycle diffs. */
export async function reloadMcp(): Promise<McpServerStatus[]> {
  const res = await runtimeRequest("/reload", { method: "POST" });
  if (!res.ok) throw new Error(`mcp reload failed: ${res.status}`);
  const body = (await res.json()) as { servers?: McpServerStatus[] };
  const servers = body.servers ?? [];
  // A reload *is* a fresh read of every server, so it seeds the cache rather than dropping it — and it
  // must write it, or the next background poll would hand back the pre-reload statuses for 30 s.
  cached = { at: Date.now(), servers };
  return servers;
}

/** PATCH one discovered tool without restarting any server. */
export async function updateMcpTool(
  name: string,
  patch: { enabled?: boolean; capability?: "read" | "execute" },
): Promise<McpToolStatus> {
  const res = await runtimeRequest(`/tools/${encodeURIComponent(name)}`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(patch),
  });
  if (!res.ok) throw new Error(`mcp tool update failed: ${res.status}`);
  const body = (await res.json()) as { tool: McpToolStatus };
  // The cached servers carry a `tools` array with this tool's old `enabled`/`capability` in it, so a
  // toggle has to drop it. Cheaper than patching the copy, and there is one reader left to re-fetch.
  invalidateMcpServers();
  return body.tool;
}

/** POST /v1/mcp/test — test one candidate definition in isolation. */
export async function testMcpServer(candidate: Record<string, unknown>): Promise<McpTestOutcome> {
  const res = await runtimeRequest("/test", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(candidate),
  });
  if (!res.ok) throw new Error(`mcp test failed: ${res.status}`);
  return (await res.json()) as McpTestOutcome;
}
