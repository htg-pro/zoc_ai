/**
 * The status bar's Connections popover, from the four services that actually answer — 01-shell.md §1.2.
 *
 * `fixtures/runtime.ts`'s `CONNECTIONS` drew ten rows with hand-written latencies ("112 ms", "138 ms",
 * "2 ms") and a "8 of 10 online" count derived from them. Every one of those numbers was a literal, and the
 * panel it feeds is the surface a user opens *specifically* to find out what is broken — the one place a
 * fabricated green dot is worst.
 *
 * | Group | Producer |
 * |---|---|
 * | Runtime | `llamacpp_status` and `agent_runtime_status` — state, port, resident model |
 * | Providers | `providerKeyStates()` — key presence, which is exactly what gates selectability |
 * | MCP servers | `GET /v1/mcp/servers` — per-server status, tool count and last error |
 *
 * ## No latency figures
 *
 * The export draws a millisecond reading per row. Nothing measures one: `llamacpp_status` reports state and
 * port, the MCP route reports status and tools, and key presence is a boolean. Timing a request here would
 * measure this app's own round-trip to a local socket, which is not the number a user reads "112 ms" as. So
 * each row says what its producer knows — "ready · port 8080", "12 tools", "key saved" — and the em-dash
 * where it knows nothing.
 *
 * ## What "online" means, precisely
 *
 * `ConnectionRow.online` feeds the head's "N of M online" and is deliberately not derived from `tone`: a
 * server that is *starting* is warn and online, a provider with no key is warn and not. That distinction is
 * the reason the field exists, and it is preserved here — each producer decides its own.
 */

import { fetchMcpServers, MCP_BACKGROUND_MAX_AGE_MS } from "@/lib/mcp-client";
import { loadProviders, providerKeyStates } from "@/lib/providers";
import { agentRuntimeStatus, llamacppStatus } from "@/lib/tauri-bridge";
import { MISSING } from "@/lib/format-elapsed";
import type { ConnectionGroup, ConnectionRow, Connections, HealthTone } from "@/shell/runtime";

/** Nothing read yet. Not "offline": that is a verdict, and this is the absence of one. */
export const NO_CONNECTIONS: Connections = { groups: [], state: "reconnecting" };

/**
 * Read all three groups.
 *
 * Every read is independent and every failure is local to its row, for the reason `overview-loader.ts` gives
 * about its four tiles: one service being down must blank its own row rather than the whole panel.
 */
export async function readConnections(): Promise<Connections> {
  const [runtime, providers, mcp] = await Promise.all([
    runtimeGroup(),
    providerGroup(),
    mcpGroup(),
  ]);
  const groups = [runtime, providers, mcp].filter((group): group is ConnectionGroup => group !== null);
  return { groups, state: connectionState(groups) };
}

/**
 * The dot in the status bar, from the groups that describe a *connection*.
 *
 * ## Why the providers group is excluded
 *
 * It used to count, and the result was a status bar that read "Reconnecting…" for ever on a working
 * machine. `providerGroup` sets `online: hasKey` — correctly, because key presence is exactly what the
 * model picker gates on — and this app ships with five cloud providers configured and no keys. Five
 * not-online rows meant the mixed branch, so a local-first app with a live engine, a live runtime and no
 * interest in OpenAI announced a connection problem it did not have, with a pulsing amber dot, from first
 * launch until someone pasted an API key.
 *
 * A missing key is a *configuration* state, not a reachability one: nothing is retrying, nothing will
 * change, and there is nothing to reconnect to. So the dot answers "can this app do work right now",
 * which is the engine, the runtime and the MCP servers — and the panel still lists the providers with
 * "key needed", where that belongs.
 *
 * `reconnecting` for an empty set stays: no reading is not a verdict.
 */
export function connectionState(groups: readonly ConnectionGroup[]): Connections["state"] {
  const rows = groups
    .filter((group) => group.id !== "providers")
    .flatMap((group) => group.rows);
  if (rows.length === 0) return "reconnecting";
  const online = rows.filter((row) => row.online).length;
  /* `offline` only when *nothing* answered — a machine with a live engine and a dead MCP server is not
   * offline, it has one broken server, and the row says which. */
  if (online === 0) return "offline";
  return online === rows.length ? "connected" : "reconnecting";
}

/**
 * Is the engine's supervisor healthy? — and `stopped` is healthy.
 *
 * A stopped engine is what every machine looks like before its first load, which is why this row's tone is
 * `warn` and not `del`. `online` has to agree with that: demanding `ready` made the status bar pulse
 * "Reconnecting…" from launch until someone loaded a model, reporting a connection problem the machine did
 * not have. Only a supervisor in `error` — or one that did not answer at all — is a fault.
 */
export function engineOnline(state: string): boolean {
  return state !== "error";
}

async function runtimeGroup(): Promise<ConnectionGroup | null> {
  const [engine, sidecar] = await Promise.all([llamacppStatus(), agentRuntimeStatus()]);
  const rows: ConnectionRow[] = [];

  if (engine === null) {
    rows.push({
      id: "llamacpp",
      name: "llama.cpp",
      meta: "Desktop_Core did not answer",
      tone: "del",
      online: false,
      error: "The llamacpp_status command failed, so the engine's state is unknown.",
    });
  } else {
    const state = engine.state ?? (engine.running ? "ready" : "stopped");
    const port = engine.port === null ? MISSING : String(engine.port);
    rows.push({
      id: "llamacpp",
      name: "llama.cpp",
      meta:
        engine.loaded_model_id === null
          ? `${state} · no model loaded`
          : `${state} · ${engine.loaded_model_id} · port ${port}`,
      tone: ENGINE_TONE[state] ?? "warn",
      online: engineOnline(state),
    });
  }

  if (sidecar === null) {
    rows.push({
      id: "agent-runtime",
      name: "Agent_Runtime",
      meta: "Desktop_Core did not answer",
      tone: "del",
      online: false,
      error: "The agent_runtime_status command failed.",
    });
  } else {
    const state = sidecar.status ?? (sidecar.running ? "running" : "stopped");
    rows.push({
      id: "agent-runtime",
      name: "Agent_Runtime",
      meta:
        sidecar.port === null
          ? state
          : `${state} · port ${String(sidecar.port)}${sidecar.restarts > 0 ? ` · ${String(sidecar.restarts)} restarts` : ""}`,
      tone: state === "running" ? "add" : state === "starting" ? "warn" : "del",
      online: state === "running",
      error: sidecar.last_error ?? undefined,
    });
  }

  return { id: "runtime", label: "Runtime", rows };
}

const ENGINE_TONE: Record<string, HealthTone> = {
  ready: "add",
  starting: "warn",
  stopped: "warn",
  error: "del",
};

/**
 * One row per configured cloud provider, plus the local engine's "no key required".
 *
 * Key presence rather than a reachability probe, because presence is what the model picker gates on
 * (`features/chat/header/model-catalogue.ts`: `!requiresKey || hasKey`). A row that said "reachable" while
 * the picker refused the model would be describing a different question than the one the user has.
 */
async function providerGroup(): Promise<ConnectionGroup | null> {
  const providers = loadProviders();
  if (providers.length === 0) return null;
  const keys = await providerKeyStates(providers);
  return {
    id: "providers",
    label: "Providers",
    rows: providers.map((provider) => {
      const hasKey = keys.get(provider.id) === true;
      return {
        id: provider.id,
        name: provider.name,
        meta: hasKey
          ? `key saved · ${String(provider.models.length)} model${provider.models.length === 1 ? "" : "s"}`
          : "key needed",
        tone: hasKey ? "add" : "warn",
        // Not online without a key: the picker cannot choose it, which is what the count is about.
        online: hasKey,
      };
    }),
  };
}

async function mcpGroup(): Promise<ConnectionGroup | null> {
  /* A background sample, so it takes a cached answer up to 30 s old. This read is the reason
   * `fetchMcpServers` has a cache at all: the route runs a full `control.refresh()` that reconciles every
   * configured peer, `refreshConnections` is on a 10 s timer, and a popover nobody has opened does not
   * justify six reconciliations a minute. `ConnectionsPanel`'s Retry goes through `refreshConnections`
   * too — one tick later at worst, against a server list that changes when a config file does. */
  const servers = await fetchMcpServers(MCP_BACKGROUND_MAX_AGE_MS).catch(() => null);
  // `null` is the runtime not answering, which the Runtime group already reports — a second red row saying
  // the same thing would double-count it in "N of M online".
  if (servers === null || servers.length === 0) return null;
  return {
    id: "mcp",
    label: "MCP servers",
    rows: servers.map((server) => ({
      id: server.id,
      name: server.id,
      meta:
        server.status === "running"
          ? `${String(server.tools.length)} tool${server.tools.length === 1 ? "" : "s"} · ${server.transport}`
          : server.status,
      tone: server.status === "running" ? "add" : server.status === "error" ? "del" : "warn",
      online: server.status === "running",
      error: server.errorReason ?? undefined,
    })),
  };
}
