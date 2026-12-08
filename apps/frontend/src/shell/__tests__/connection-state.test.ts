/**
 * What the status bar's dot is allowed to claim — 01-shell.md §1.2.
 *
 * Both screenshots of a working machine showed the same thing: a pulsing amber dot reading
 * "Reconnecting…", beside a loaded model, a live runtime and a terminal at a prompt. Nothing was
 * reconnecting. Two independent rules produced it, and both said "not online" about a state that is
 * completely normal:
 *
 *   - **A cloud provider with no API key.** `providerGroup` sets `online: hasKey`, which is right for the
 *     model picker's gate and wrong as connectivity: five providers ship configured, a local-first machine
 *     has keys for none of them, and nothing is retrying anything. That is configuration, not reachability.
 *   - **An engine that has not loaded a model yet.** `stopped` is what every machine looks like before its
 *     first run — the row's own tone says `warn`, not `del` — but `online` demanded `ready`.
 *
 * So the dot now answers "can this app do work right now", from the services only. These assertions are
 * what keep a normal idle machine from reporting a fault.
 */
import { describe, expect, it } from "vitest";

import { connectionState, engineOnline } from "@/shell/connections";

import type { ConnectionGroup, ConnectionRow } from "@/shell/runtime";

function row(id: string, online: boolean): ConnectionRow {
  return { id, name: id, meta: online ? "ready" : "not ready", tone: online ? "add" : "warn", online };
}

function group(id: string, rows: ConnectionRow[]): ConnectionGroup {
  return { id, label: id, rows };
}

/** The five providers this app ships configured, none of which has a key on a fresh machine. */
const KEYLESS_PROVIDERS = group("providers", [
  row("openai", false),
  row("google", false),
  row("groq", false),
  row("xai", false),
  row("anthropic", false),
]);

describe("the status-bar connection state", () => {
  it("is connected on a working machine that has no cloud keys", () => {
    // The exact machine in the screenshots: engine and runtime up, five keyless providers, no MCP servers.
    const groups = [
      group("runtime", [row("llamacpp", true), row("agent-runtime", true)]),
      KEYLESS_PROVIDERS,
    ];
    expect(connectionState(groups)).toBe("connected");
  });

  it("treats a stopped engine as healthy, because that is a machine before its first load", () => {
    // The second of the two rules, asserted where it lives rather than through a row this file built:
    // `stopped` and `starting` are idle states, and only the supervisor's own `error` is a fault.
    expect(engineOnline("ready")).toBe(true);
    expect(engineOnline("stopped")).toBe(true);
    expect(engineOnline("starting")).toBe(true);
    expect(engineOnline("error")).toBe(false);
  });

  it("reports the mixed state when a service is actually down", () => {
    // Half the point of not counting providers is that this still fires: a dead runtime is a real fault,
    // and the dot has to say so.
    const groups = [
      group("runtime", [row("llamacpp", true), row("agent-runtime", false)]),
      KEYLESS_PROVIDERS,
    ];
    expect(connectionState(groups)).toBe("reconnecting");
  });

  it("is offline only when no service answered at all", () => {
    const groups = [
      group("runtime", [row("llamacpp", false), row("agent-runtime", false)]),
      // Providers cannot rescue it either — they are not a service this app talks to on its own.
      group("providers", [row("openai", true)]),
    ];
    expect(connectionState(groups)).toBe("offline");
  });

  it("counts a broken MCP server, since that one is a connection", () => {
    const groups = [
      group("runtime", [row("llamacpp", true), row("agent-runtime", true)]),
      group("mcp", [row("filesystem", true), row("playwright", false)]),
    ];
    expect(connectionState(groups)).toBe("reconnecting");

    const healthy = [
      group("runtime", [row("llamacpp", true), row("agent-runtime", true)]),
      group("mcp", [row("filesystem", true)]),
    ];
    expect(connectionState(healthy)).toBe("connected");
  });

  it("says reconnecting when nothing has been read, rather than guessing", () => {
    expect(connectionState([])).toBe("reconnecting");
    // A providers-only reading is no reading at all for this purpose.
    expect(connectionState([KEYLESS_PROVIDERS])).toBe("reconnecting");
  });
});
