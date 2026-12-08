/**
 * The right panel's Tools view — §1.1's third named tab, over the runtime's own catalogue.
 *
 * `GET /v1/tools` is the only honest answer to "what can the model call": the registry is composed in
 * the Agent_Runtime process (`tools/registry.ts`), not in this one, so a hand-written list here would be
 * a second opinion that drifts. `lib/tool-catalogue.ts` was the client for it with no caller.
 *
 * ## What the panel adds to the list
 *
 * Which tools the permission gate wraps (`gated`), and what the *current* approval policy will do about
 * them — the same `RunMode` the Working Page's Approvals chip sets, read from the trust store. That pair
 * is the useful fact: "this tool is gated" and "your policy approves everything" together mean it will
 * not ask, and a user surprised by an agent writing files needs to see both in one place.
 *
 * ## Grouped by kind, in the registry's own taxonomy
 *
 * `read`/`write`/`execute` and the control kinds are the registry's words. Renaming them here would put
 * a second vocabulary between the user and the audit log, which prints the registry's.
 */

import { AlertTriangle, ShieldCheck, Wrench } from "lucide-react";
import { useEffect, useState } from "react";

import { EmptyState, ErrorState } from "@/components/ui";
import { fetchToolCatalogue, type ToolDescriptorSummary } from "@/lib/tool-catalogue";
import { getTrustConfig } from "@/lib/trust";
import { cn } from "@/lib/utils";
import { APPROVALS_LABEL } from "@/screens/working-page-store";

/** What the policy in force does with a gated tool. One sentence, from the run mode. */
const POLICY_NOTE: Readonly<Record<string, string>> = {
  ask: "Gated tools ask you before they run.",
  allowlist: "Only allowlisted commands run without asking; everything else is refused.",
  sandboxed: "Gated tools run against an isolated copy, and changes wait for review.",
  all: "Gated tools run without asking. Destructive actions still ask.",
};

export function ToolsPanel() {
  const [tools, setTools] = useState<readonly ToolDescriptorSummary[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const runMode = getTrustConfig().runMode;

  useEffect(() => {
    let live = true;
    void fetchToolCatalogue()
      .then((rows) => {
        if (live) setTools(rows);
      })
      .catch((cause: unknown) => {
        if (live) setError(cause instanceof Error ? cause.message : String(cause));
      });
    return () => {
      live = false;
    };
  }, []);

  if (error !== null) {
    return (
      <ErrorState
        cause="The agent runtime did not answer, so there is no tool catalogue to show — tools are registered in that process, not this one."
        detail={error}
        onRetry={() => {
          setError(null);
          setTools(null);
          void fetchToolCatalogue()
            .then(setTools)
            .catch((cause: unknown) => {
              setError(cause instanceof Error ? cause.message : String(cause));
            });
        }}
      />
    );
  }

  if (tools === null) {
    return <EmptyState icon={Wrench} title="Reading the tool catalogue" hint="From the agent runtime." />;
  }

  if (tools.length === 0) {
    return (
      <EmptyState
        icon={Wrench}
        title="No tools registered"
        hint="The runtime answered with an empty catalogue, which means this run would have nothing to call."
      />
    );
  }

  const kinds = [...new Set(tools.map((tool) => tool.kind))].sort((a, b) => a.localeCompare(b));

  return (
    <div className="zoc-scroll flex min-h-0 flex-1 flex-col overflow-y-auto p-[6px]">
      <div className="mb-1 flex w-full flex-row items-start gap-[7px] rounded-[7px] border border-border bg-bg-1 p-[7px_9px]">
        <ShieldCheck size={13} strokeWidth={1.9} className="mt-px shrink-0 text-accent" aria-hidden />
        <p className="min-w-0 font-ui text-[10.5px] leading-[1.5] text-text-2">
          <span className="text-text-1">{APPROVALS_LABEL[runMode]}</span>
          {` — ${POLICY_NOTE[runMode] ?? ""}`}
        </p>
      </div>

      {kinds.map((kind) => (
        <div key={kind} className="flex w-full flex-col">
          <p className="px-[8px] pb-1 pt-2 font-ui text-[9.5px] font-semibold uppercase tracking-[0.07em] text-text-3">
            {kind}
          </p>
          {tools
            .filter((tool) => tool.kind === kind)
            .map((tool) => (
              <div
                key={tool.name}
                className="flex w-full flex-row items-start gap-[7px] rounded-[5px] p-[5px_8px] hover:bg-bg-2"
              >
                <div className="flex min-w-0 flex-1 flex-col gap-[2px]">
                  <span className="truncate font-mono text-[11px] text-text-1">{tool.name}</span>
                  <span className="line-clamp-2 font-ui text-[10.5px] leading-[1.45] text-text-3">
                    {tool.description}
                  </span>
                </div>
                {tool.gated ? (
                  <span
                    className={cn(
                      "mt-px inline-flex shrink-0 items-center gap-1 rounded-chip border p-[2px_5px] font-mono text-[9.5px]",
                      runMode === "all"
                        ? "border-warn/40 text-warn"
                        : "border-border-2 text-text-3",
                    )}
                    title={
                      runMode === "all"
                        ? "Gated, but your policy approves everything — this runs without asking."
                        : "The permission gate wraps this tool."
                    }
                  >
                    {runMode === "all" ? (
                      <AlertTriangle size={9} strokeWidth={2.2} aria-hidden />
                    ) : null}
                    gated
                  </span>
                ) : null}
              </div>
            ))}
        </div>
      ))}
    </div>
  );
}
