/**
 * Settings → Agents — 05-settings-pages.md §5.16, and the page that replaces "No subagents in this
 * build" (P2 item 15).
 *
 * ## Why there is no list of configured agents
 *
 * Because a ZOC subagent is not a configured thing. The parent's model calls `spawn_subagent` with a
 * task, and Agent_Runtime runs a child on the same model with a read-only registry — so there is no
 * name to register, no per-agent model to pick and no prompt to store. A grid of four agent cards would
 * be the invented list the page this replaces refused to draw.
 *
 * What is configurable about a subagent is nothing the renderer decides: the budget, the step ceiling
 * and the registry are the runtime's, and they are stated here rather than mirrored into a settings key
 * nothing would read.
 *
 * ## Why the child is read-only, on the page as well as in the code
 *
 * Users will ask why a subagent cannot edit files, so the answer is on the page: one gated mutation
 * path is what makes the plan and the per-hunk review unavoidable, and a child that wrote would have to
 * raise an approval for a change the user never saw proposed. Children gather; the parent writes.
 */

import { Bot } from "lucide-react";

import { Pill, Section, SettingRow, SettingsCard } from "@/components/ui";

import { SettingsPage } from "../SettingsPage";

/** Agent_Runtime's own bounds (`tools/subagent.ts`), restated rather than re-decided. */
const MAX_SUBAGENTS_PER_RUN = 6;
const SUBAGENT_MAX_STEPS = 12;

export function AgentsPage() {
  return (
    <SettingsPage title="Agents">
      <Section title="Delegation">
        <SettingsCard>
          <SettingRow
            title="Subagents"
            description="The agent can delegate a self-contained investigation to a child and get back a summary instead of the files it had to read. It decides when; there is nothing to switch on."
            control={
              <span className="flex flex-row items-center gap-1.5">
                <Bot size={13} strokeWidth={1.9} aria-hidden className="text-text-3" />
                <Pill size="sm" tone="add">
                  live
                </Pill>
              </span>
            }
          />
          <SettingRow
            title="Subagents per run"
            description="Counted by the runtime where the model cannot reach it. Past the limit the delegation is refused and the parent is told to finish the work itself."
            control={
              <span className="font-mono text-[11px] text-text-3">
                {String(MAX_SUBAGENTS_PER_RUN)}
              </span>
            }
          />
          <SettingRow
            title="Steps per subagent"
            description="A child that hits the ceiling returns what it found and says the answer is partial — a truncated summary beats an error. The parent's own ceiling is 40."
            control={
              <span className="font-mono text-[11px] text-text-3">
                {String(SUBAGENT_MAX_STEPS)}
              </span>
            }
          />
        </SettingsCard>
      </Section>

      <Section title="What a subagent may do">
        <SettingsCard>
          <SettingRow
            title="Read, list, grep, search"
            description="A child gets Ask mode's registry, whatever mode the parent is in, plus the MCP tools you marked read-only."
            control={
              <Pill size="sm" tone="add">
                allowed
              </Pill>
            }
          />
          <SettingRow
            title="Change files, run commands, propose plans"
            description="Never. One gated mutation path is what makes the plan and the per-hunk review unavoidable, and a child that wrote would need approval for a change you never saw proposed. Children gather; the parent writes."
            control={
              <Pill size="sm" tone="warn">
                refused
              </Pill>
            }
          />
          <SettingRow
            title="Delegate further"
            description="Never. A child's registry is built without the delegation tool, and the runtime refuses to spawn one that carries it rather than trusting the build."
            control={
              <Pill size="sm" tone="warn">
                refused
              </Pill>
            }
          />
        </SettingsCard>
      </Section>

      <Section title="Model and lifecycle">
        <SettingsCard>
          <SettingRow
            title="Subagent model"
            description="A child runs on the model and the instructions of the run that spawned it, so a subagent is a narrower agent rather than a differently-configured one."
            control={<span className="font-mono text-[11px] text-text-3">inherits the run</span>}
          />
          <SettingRow
            title="Cancelling a run"
            description="Cancels the children it is waiting on, and starts no new one — the run's signal is the child's."
            control={
              <Pill size="sm" tone="add">
                live
              </Pill>
            }
          />
          <SettingRow
            title="Worktree"
            description="A child reads the same tree as its parent, including the run's own worktree when the run is isolated — see Settings → Git & Worktrees."
            control={
              <Pill size="sm" tone="add">
                shared
              </Pill>
            }
          />
        </SettingsCard>
      </Section>
    </SettingsPage>
  );
}
