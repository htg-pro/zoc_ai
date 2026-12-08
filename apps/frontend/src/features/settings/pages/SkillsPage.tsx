/**
 * Settings → Skills — 05-settings-pages.md §5.15, and the page that replaces "No skill system in this
 * build" (P4 item 22).
 *
 * ## What a skill is, on this page
 *
 * A directory holding a `SKILL.md`: frontmatter naming it and saying when to use it, then instructions.
 * Two places they can live — the workspace's `.zoc/skills/`, which ships with the repository, and
 * `~/.zoc-studio/skills/`, which follows the person — and the `source` pill on each row says which. The
 * list is `GET /v1/skills`, Agent_Runtime's own discovery, so this page shows exactly what the model was
 * told about.
 *
 * A name defined in both resolves to the workspace's copy, because that is the one the team agreed on;
 * the shadowed personal skill appears under **Not loaded** with that as its reason.
 *
 * ## Why there is no "New skill" button
 *
 * A skill is a file in the repository, reviewed like any other file. A button here would either write
 * into the user's repo from a settings popup or open an editor that already exists one pane over.
 * The page tells you where they live and whether yours loaded, which is the part nothing else can.
 *
 * ## Why failures are a section rather than a toast
 *
 * The whole failure mode of a skill system is a skill that silently does nothing: a missing
 * description, a name with a space, two directories claiming one name. The runtime refuses each of
 * those and says why, so those reasons are on the page next to the ones that worked.
 */

import { AlertTriangle, Sparkles } from "lucide-react";
import { useEffect, useState } from "react";

import { EmptyState, Pill, Section, SettingRow, SettingsCard } from "@/components/ui";
import { fetchSkills, type SkillCatalogue } from "@/lib/skills-client";

import { SettingsPage } from "../SettingsPage";

/** Where the runtime looks. Restated rather than imported: the renderer holds no copy of the loader. */
const SKILLS_DIR = ".zoc/skills";

export function SkillsPage() {
  const [catalogue, setCatalogue] = useState<SkillCatalogue | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [filter, setFilter] = useState("");

  useEffect(() => {
    let live = true;
    void fetchSkills().then((answer) => {
      if (!live) return;
      setCatalogue(answer);
      setLoaded(true);
    });
    return () => {
      live = false;
    };
  }, []);

  const needle = filter.trim().toLowerCase();
  const shown = (catalogue?.skills ?? []).filter(
    (skill) =>
      needle === "" ||
      skill.name.toLowerCase().includes(needle) ||
      skill.description.toLowerCase().includes(needle) ||
      skill.path.toLowerCase().includes(needle),
  );

  return (
    <SettingsPage title="Skills">
      <div className="flex h-[34px] shrink-0 flex-row items-center gap-3">
        <input
          aria-label="Search skills by name, description or path…"
          placeholder="Search skills by name, description or path…"
          value={filter}
          onChange={(event) => {
            setFilter(event.target.value);
          }}
          className="h-[30px] w-[300px] rounded-control border border-border-2 bg-bg-3 px-2 font-ui text-[11.5px] text-text-1 placeholder:text-text-3"
        />
        <div className="flex-1" />
        <span className="font-mono text-[10.5px] text-text-3">
          {SKILLS_DIR}/ · ~/.zoc-studio/skills/
        </span>
      </div>

      <Section title="Skills">
        <SettingsCard className="px-0 py-0">
          {shown.length === 0 ? (
            <EmptyState
              icon={Sparkles}
              title={
                !loaded
                  ? "Reading the workspace…"
                  : catalogue === null
                    ? "Agent_Runtime is not reachable"
                    : (catalogue.skills.length === 0
                      ? "No skills in this workspace"
                      : "No skill matches that search")
              }
              hint={
                !loaded
                  ? "One moment."
                  : catalogue === null
                    ? "The skills list comes from the runtime. Settings → Runtime shows whether it is running."
                    : (catalogue.skills.length === 0
                      ? `Add ${SKILLS_DIR}/<name>/SKILL.md with a name and description in its frontmatter, then reopen this page. The agent is told each skill's description and loads the instructions only when it uses one.`
                      : "Clear the search to see the rest.")
              }
            />
          ) : (
            shown.map((skill) => (
              <SettingRow
                key={skill.path}
                title={skill.name}
                description={skill.description}
                control={
                  // Which directory it came from, and the full path on hover. The source is what the
                  // second column is *for*: a name that appears once here may exist in both places, and
                  // the workspace's copy is the one that won.
                  <span
                    className="flex flex-row items-center gap-1.5"
                    title={skill.path}
                  >
                    <Pill size="sm" tone={skill.source === "user" ? undefined : "add"}>
                      {skill.source}
                    </Pill>
                  </span>
                }
              />
            ))
          )}
        </SettingsCard>
      </Section>

      {catalogue === null || catalogue.problems.length === 0 ? null : (
        <Section title="Not loaded">
          <p className="font-ui text-[10.5px] text-text-3">
            These look like skills and were refused — including a personal skill whose name a workspace
            skill already uses. The agent was not told about any of them.
          </p>
          <SettingsCard>
            {catalogue.problems.map((problem) => (
              <SettingRow
                key={problem.path}
                title={problem.path}
                description={problem.reason}
                control={
                  <span className="flex flex-row items-center gap-1.5">
                    <AlertTriangle size={13} strokeWidth={1.9} aria-hidden className="text-warn" />
                    <Pill size="sm" tone="warn">
                      skipped
                    </Pill>
                  </span>
                }
              />
            ))}
          </SettingsCard>
        </Section>
      )}

      <Section title="How they reach the model">
        <SettingsCard>
          <SettingRow
            title="Descriptions are always in context"
            description="Every skill's name and description is added to the run's instructions, so the model can choose one. The instructions themselves are not — 33 skills would otherwise cost 33 bodies before you typed anything."
            control={
              <Pill size="sm" tone="add">
                live
              </Pill>
            }
          />
          <SettingRow
            title="Instructions load on use"
            description="The model calls use_skill with a name and gets that skill's text back as a tool result. Reading a file the workspace ships needs no approval, so the call is not gated."
            control={<span className="font-mono text-[11px] text-text-3">use_skill</span>}
          />
          <SettingRow
            title="A skill cannot widen what the agent may do"
            description="Its instructions are followed through the same tools and the same permission gate as anything else. A skill that says to run a command still asks, exactly as the agent asking would."
            control={
              <Pill size="sm" tone="add">
                gated
              </Pill>
            }
          />
          <SettingRow
            title="Captured once per run"
            description="Skills are read when a run starts. Editing one mid-run does not change what that run is following — the transcript would otherwise not say which version ran."
            control={
              <Pill size="sm" tone="add">
                per run
              </Pill>
            }
          />
        </SettingsCard>
      </Section>
    </SettingsPage>
  );
}
