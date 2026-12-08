/**
 * Settings → MCP Servers — 05-settings-pages.md §5.19, frame `png/34-settings-mcp-servers.png`.
 *
 * ## Live state, from the runtime that owns it
 *
 * `GET /v1/mcp/servers` returns every configured server with its transport, its command or URL, its
 * discovered tools and its runtime status — so the dot, the mono second line, the tool count and the
 * error text are all reads. The export's "3ms" is not drawn: no latency figure crosses that boundary,
 * and a made-up millisecond count on a diagnostics row is exactly the kind of number that gets trusted.
 *
 * ## What the row's Toggle does, precisely
 *
 * There is no route that enables or disables a *server* — `apps/agent-runtime/src/http/mcp-routes.ts`
 * exposes servers (GET), tools (PATCH), reload and test. What the runtime does expose is per-tool
 * enablement, so the Toggle turns every tool of that server on or off, which is the effect the user is
 * reaching for: the server's tools stop being offered to the model. The process itself keeps running,
 * and the row says so on hover rather than implying it stopped.
 *
 * `reload` is the reconnect the export's `refresh-cw` draws, and it is the whole-set reload the runtime
 * offers — the export puts the control on each row, so each row's button reloads and then reports what
 * happened to *that* server.
 */

import { RefreshCw, ServerOff } from "lucide-react";
import { useEffect, useState } from "react";

import {
  Button,
  EmptyState,
  IconButton,
  Pill,
  Section,
  SettingRow,
  SettingsCard,
  Toggle,
} from "@/components/ui";
import { fetchMcpServers, reloadMcp, updateMcpTool, type McpServerStatus } from "@/lib/mcp-client";
import { cn } from "@/lib/utils";

import { SettingsPage } from "../SettingsPage";

const DOT: Record<McpServerStatus["status"], string> = {
  running: "bg-add",
  stopped: "bg-warn",
  error: "bg-del",
};

export function McpServersPage() {
  const [servers, setServers] = useState<McpServerStatus[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [query, setQuery] = useState("");

  const load = () => {
    void fetchMcpServers()
      .then((next) => {
        setServers(next);
        setFailed(false);
      })
      .catch(() => {
        setServers([]);
        setFailed(true);
      });
  };

  useEffect(load, []);

  const needle = query.trim().toLowerCase();
  const shown = (servers ?? []).filter(
    (server) => needle.length === 0 || server.id.toLowerCase().includes(needle),
  );

  return (
    <SettingsPage title="MCP Servers">
      <div className="flex h-[34px] shrink-0 flex-row items-center gap-3">
        <input
          value={query}
          onChange={(event) => {
            setQuery(event.target.value);
          }}
          aria-label="Search servers"
          placeholder="Search servers…"
          className="h-[30px] w-[280px] rounded-control border border-border-2 bg-bg-3 px-2 font-ui text-[11.5px] text-text-1 outline-none placeholder:text-text-3 focus-visible:border-accent"
        />
        <div className="flex-1" />
        <Button
          size="sm"
          disabled
          title="Servers are declared in the MCP config file the runtime loads. There is no write route for one yet, so adding a server means editing that file."
        >
          Add server
        </Button>
      </div>

      <Section title="Connected servers">
        <SettingsCard className={shown.length === 0 ? "px-0 py-0" : undefined}>
          {servers === null ? (
            <p className="px-4 py-5 font-ui text-[11.5px] text-text-3">Asking the runtime…</p>
          ) : shown.length === 0 ? (
            <EmptyState
              icon={ServerOff}
              title={failed ? "The runtime did not answer" : "No servers configured"}
              hint={
                failed
                  ? "Agent_Runtime serves this list. With it down, the configured servers cannot be reported — this is not a claim that there are none."
                  : "A server is declared in the MCP config file the runtime reads at startup."
              }
            />
          ) : (
            shown.map((server) => (
              <ServerRow
                key={server.id}
                server={server}
                busy={busy === server.id}
                onReload={() => {
                  setBusy(server.id);
                  void reloadMcp()
                    .then(setServers)
                    .catch(() => {
                      setFailed(true);
                    })
                    .finally(() => {
                      setBusy(null);
                    });
                }}
                onToggleTools={(enabled) => {
                  setBusy(server.id);
                  void Promise.all(
                    server.tools.map((tool) => updateMcpTool(tool.name, { enabled })),
                  )
                    .then(load)
                    .finally(() => {
                      setBusy(null);
                    });
                }}
              />
            ))
          )}
        </SettingsCard>
      </Section>

      <Section title="Server defaults">
        <SettingsCard>
          <SettingRow
            title="Start servers"
            description="On demand keeps idle servers unloaded"
            disabled
            control={
              <span
                className="font-mono text-[11px] text-text-3"
                title="Agent_Runtime starts configured servers with the session; there is no start policy to choose from yet."
              >
                On demand
              </span>
            }
          />
          <SettingRow
            title="Auto-approve read-only tools"
            description="Set per server, in the config file's own autoApprove list."
            disabled
            control={
              <Toggle
                checked={false}
                disabled
                title="This is a per-server list in the MCP config, not a global switch — a global one here would silently outrank it."
                aria-label="Auto-approve read-only tools"
              />
            }
          />
          <SettingRow
            title="Handshake timeout"
            description="Owned by the runtime's MCP client, which takes no setting for it yet."
            disabled
            control={<span className="font-mono text-[11px] text-text-3">10s</span>}
          />
          <SettingRow
            title="Server config file"
            description="Read at startup by Agent_Runtime. Both scopes are merged, workspace last."
            control={<span className="font-mono text-[11px] text-text-2">~/.zoc/mcp.json</span>}
          />
        </SettingsCard>
      </Section>
    </SettingsPage>
  );
}

function ServerRow({
  server,
  busy,
  onReload,
  onToggleTools,
}: {
  server: McpServerStatus;
  busy: boolean;
  onReload: () => void;
  onToggleTools: (enabled: boolean) => void;
}) {
  const enabledTools = server.tools.filter((tool) => tool.enabled).length;
  const target = server.command === null ? (server.url ?? "") : [server.command, ...server.args].join(" ");

  return (
    <SettingRow
      title={server.id}
      description={
        <span className="font-mono">
          {`${server.transport} · ${String(server.tools.length)} tools`}
          {enabledTools === server.tools.length ? "" : ` · ${String(enabledTools)} enabled`}
          {target === "" ? "" : ` · ${target}`}
        </span>
      }
      status={
        server.errorReason === null ? null : (
          <p role="alert" className="font-mono text-[10.5px] text-del">
            {server.errorReason}
          </p>
        )
      }
      control={(ids) => (
        <>
          <span
            aria-hidden
            className={cn("size-[7px] shrink-0 rounded-full", DOT[server.status])}
            title={server.status}
          />
          <Pill size="sm">{server.transport}</Pill>
          <IconButton
            icon={RefreshCw}
            label={`Reconnect ${server.id}`}
            size={24}
            disabled={busy}
            onClick={onReload}
          />
          <Toggle
            checked={enabledTools > 0}
            disabled={busy || server.tools.length === 0}
            title="Turns every tool this server exposes on or off. The server process itself is started by the runtime."
            onCheckedChange={onToggleTools}
            aria-labelledby={ids.titleId}
          />
        </>
      )}
    />
  );
}
