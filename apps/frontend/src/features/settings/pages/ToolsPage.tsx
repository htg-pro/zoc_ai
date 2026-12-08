/**
 * Settings → Tools — 05-settings-pages.md §5.21, frame `png/36-settings-tools.png`.
 *
 * ## The tools are this app's tools
 *
 * The export lists Read file / Write file / Edit file / Glob / Grep / Bash / … , which is another
 * agent's tool set. This one's is `apps/agent-runtime/src/tools/registry.ts` — `workspace_read`,
 * `workspace_search_context`, `workspace_apply_hunks`, `workspace_run_command`, `workspace_run_tests`,
 * plus whatever MCP contributes — and it is read over `GET /v1/tools` rather than restated here,
 * because the process that composes the registry is the only thing that knows what is in it.
 *
 * The two columns and the card-per-group are the export's; the groups are the registry's own `kind`,
 * which is also what the permission gate keys off.
 *
 * ## What can be switched off, and what cannot
 *
 * | Row | Toggle |
 * |---|---|
 * | MCP tool | **real** — `PATCH /v1/mcp/tools/:name`, which the runtime honours when it builds the registry |
 * | built-in tool | **read-only** — no field on the run request carries a tool filter, in either direction |
 *
 * §5.21 asks that turning a tool off remove it from the list sent to the model. For MCP tools that is
 * exactly what the PATCH does. For the built-ins it would need a `disabledTools` field on
 * `AgentRunRequest` *and* a filter in the runtime's registry builder — a protocol change across two
 * processes, not a settings page. Until that exists the built-in rows say what governs them instead:
 * the approval mode, which is real, and which the "needs approval" pills read live.
 */

import { useEffect, useState } from "react";

import { Button, Pill, Section, SettingRow, SettingsCard, Toggle, TwoCol } from "@/components/ui";
import { fetchMcpServers, updateMcpTool, type McpToolStatus } from "@/lib/mcp-client";
import { fetchToolCatalogue, type ToolDescriptorSummary } from "@/lib/tool-catalogue";
import { getTrustConfig, subscribeTrust } from "@/lib/trust";

import { SettingsPage } from "../SettingsPage";

/** The registry's kinds, in the order the two columns read best. */
const GROUP_TITLE: Record<string, string> = {
  read: "Read",
  write: "Write",
  execute: "Execution",
  control: "Control",
};

export function ToolsPage() {
  const [builtin, setBuiltin] = useState<ToolDescriptorSummary[] | null>(null);
  const [mcp, setMcp] = useState<McpToolStatus[]>([]);
  const [failed, setFailed] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const runMode = useRunMode();

  const load = () => {
    void Promise.all([fetchToolCatalogue(), fetchMcpServers()])
      .then(([tools, servers]) => {
        setBuiltin(tools);
        setMcp(servers.flatMap((server) => server.tools));
        setFailed(false);
      })
      .catch(() => {
        setBuiltin([]);
        setFailed(true);
      });
  };

  useEffect(load, []);

  // "needs approval" is the gate's own answer, not a second opinion: in Full auto nothing prompts.
  const needsApproval = runMode !== "all";
  const groups = groupByKind(builtin ?? []);

  return (
    <SettingsPage title="Tools">
      <div className="flex h-[30px] shrink-0 flex-row items-center gap-3">
        <p className="font-ui text-[11.5px] text-text-2">
          Tools the agent may call. Disabling a tool hides it from every model and agent.
        </p>
        <div className="flex-1" />
        <Button
          size="sm"
          variant="secondary"
          disabled={mcp.every((tool) => tool.enabled)}
          onClick={() => {
            setBusy("*");
            void Promise.all(
              mcp.filter((tool) => !tool.enabled).map((tool) => updateMcpTool(tool.name, { enabled: true })),
            )
              .then(load)
              .finally(() => {
                setBusy(null);
              });
          }}
        >
          Reset to defaults
        </Button>
      </div>

      {builtin === null ? (
        <p className="font-ui text-[11.5px] text-text-3">Asking the runtime for its tool list…</p>
      ) : failed ? (
        <p role="alert" className="font-ui text-[11.5px] text-warn">
          Agent_Runtime did not answer, so its tool list cannot be shown. This is not a claim that the
          agent has no tools.
        </p>
      ) : (
        <TwoCol>
          <div className="flex flex-col gap-5">
            {groups.slice(0, Math.ceil(groups.length / 2)).map(([kind, tools]) => (
              <BuiltinCard key={kind} kind={kind} tools={tools} needsApproval={needsApproval} />
            ))}
          </div>
          <div className="flex flex-col gap-5">
            {groups.slice(Math.ceil(groups.length / 2)).map(([kind, tools]) => (
              <BuiltinCard key={kind} kind={kind} tools={tools} needsApproval={needsApproval} />
            ))}
            {mcp.length === 0 ? null : (
              <Section title="MCP">
                <SettingsCard>
                  {mcp.map((tool) => (
                    <SettingRow
                      key={tool.name}
                      title={tool.bareName}
                      description={tool.description ?? `From ${tool.serverId}.`}
                      control={(ids) => (
                        <>
                          {needsApproval && tool.capability === "execute" ? (
                            <Pill size="sm" tone="warn">
                              needs approval
                            </Pill>
                          ) : null}
                          <Toggle
                            checked={tool.enabled}
                            disabled={busy !== null}
                            onCheckedChange={(enabled) => {
                              setBusy(tool.name);
                              void updateMcpTool(tool.name, { enabled })
                                .then(load)
                                .finally(() => {
                                  setBusy(null);
                                });
                            }}
                            aria-labelledby={ids.titleId}
                          />
                        </>
                      )}
                    />
                  ))}
                </SettingsCard>
              </Section>
            )}
          </div>
        </TwoCol>
      )}
    </SettingsPage>
  );
}

function BuiltinCard({
  kind,
  tools,
  needsApproval,
}: {
  kind: string;
  tools: ToolDescriptorSummary[];
  needsApproval: boolean;
}) {
  return (
    <Section title={GROUP_TITLE[kind] ?? kind}>
      <SettingsCard>
        {tools.map((tool) => (
          <SettingRow
            key={tool.name}
            title={tool.name}
            description={tool.description}
            control={
              <>
                {needsApproval && tool.gated ? (
                  <Pill size="sm" tone="warn">
                    needs approval
                  </Pill>
                ) : null}
                <Toggle
                  checked
                  disabled
                  title="Built-in tools are composed per run by Agent_Runtime, which takes no tool filter yet. The approval mode is what governs them."
                  aria-label={tool.name}
                />
              </>
            }
          />
        ))}
      </SettingsCard>
    </Section>
  );
}

function groupByKind(tools: ToolDescriptorSummary[]): [string, ToolDescriptorSummary[]][] {
  const groups = new Map<string, ToolDescriptorSummary[]>();
  for (const tool of tools) {
    const list = groups.get(tool.kind) ?? [];
    list.push(tool);
    groups.set(tool.kind, list);
  }
  return [...groups.entries()].sort(([a], [b]) => a.localeCompare(b));
}

function useRunMode() {
  const [mode, setMode] = useState(() => getTrustConfig().runMode);
  useEffect(() => subscribeTrust(() => setMode(getTrustConfig().runMode)), []);
  return mode;
}
