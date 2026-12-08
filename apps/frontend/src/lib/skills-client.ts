/**
 * Settings → Skills' data source — P4 item 22, renderer half.
 *
 * One `GET /v1/skills` against Agent_Runtime. The parser and the discovery live there
 * (`agent/skills.ts`), and this file deliberately holds neither: a second frontmatter parser in the
 * renderer is a second opinion about what a skill is, and the two would drift the first time a field
 * was added. `lib/rules-sources.ts` is a copy of its runtime twin for a reason that does not apply
 * here — that one is pure string work with no endpoint behind it.
 *
 * No cache, unlike `mcp-client.ts`: this GET lists a directory, nothing reconciles, and the page's
 * whole job is to answer "did the skill I just wrote load?".
 */

import { resolveRuntimeEndpoint, runtimeAuthHeaders } from "@/lib/runtime-endpoint";

/** One loaded skill, as the catalogue reports it. Bodies are not sent. */
export interface SkillSummary {
  name: string;
  description: string;
  /** Workspace-relative for a workspace skill; absolute for one under `~/.zoc-studio/skills`. */
  path: string;
  /** Which of the two directories it came from. `workspace` wins a name clash. */
  source: "workspace" | "user";
}

/** A skill directory that did not load, and why. */
export interface SkillProblem {
  path: string;
  reason: string;
}

export interface SkillCatalogue {
  skills: SkillSummary[];
  problems: SkillProblem[];
}

/**
 * Read the workspace's skills.
 *
 * `null` when the runtime cannot be reached, which the page renders as "not connected" rather than as
 * an empty workspace — those are different facts and only one of them is the user's to fix.
 */
export async function fetchSkills(): Promise<SkillCatalogue | null> {
  try {
    const runtime = await resolveRuntimeEndpoint();
    const response = await fetch(`${runtime.baseUrl}/v1/skills`, {
      headers: runtimeAuthHeaders(runtime),
    });
    if (!response.ok) return null;
    const body = (await response.json()) as Partial<SkillCatalogue>;
    return { skills: body.skills ?? [], problems: body.problems ?? [] };
  } catch {
    return null;
  }
}
