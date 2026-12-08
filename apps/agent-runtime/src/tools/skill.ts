/**
 * `use_skill` — P4 item 22's dispatcher half.
 *
 * Feature: zoc-agent-chat-rebuild, P4 item 22 (R11.3, R32.5).
 *
 * The tool that turns a listed skill into instructions the model is actually following. `read` kind and
 * ungated: it returns text from a file the workspace ships, which is the same privilege `workspace_read`
 * has, and gating it would put an approval prompt in front of "may I read my own instructions".
 *
 * ## Why the catalogue is captured, not re-read
 *
 * The Run's skills are discovered once, before the loop starts, and this tool answers from that
 * snapshot. Re-reading per call would let a skill's body change mid-Run — so the model could follow
 * instructions the user never saw, and the transcript would not say which version ran.
 *
 * ## A miss names what exists
 *
 * A model that guesses `deploy` when the skill is `deploy-staging` gets the list back, because the
 * alternative — "unknown skill" — is a refusal it can only answer by guessing again.
 */

import { tool, type Tool } from "ai";
import { z } from "zod";

import type { Skill } from "../agent/skills.ts";

export const SKILL_TOOL = "use_skill";

/** What the parent gets back. A miss is a result, not a throw (R6.6). */
interface SkillResult {
  readonly ok: boolean;
  readonly name?: string;
  readonly path?: string;
  /** The skill's instructions. Present only on a hit. */
  readonly instructions?: string;
  readonly code?: string;
  readonly message?: string;
  readonly available?: readonly string[];
  readonly retryable?: boolean;
}

export function createSkillTool(skills: readonly Skill[], onUse?: (name: string) => void): Tool {
  const byName = new Map(skills.map((skill) => [skill.name, skill]));

  return tool({
    description:
      "Load one of this workspace's skills and follow the instructions it returns. Call it when a " +
      "listed skill matches the task; the skills are listed in your instructions with a description " +
      "each, and only their names and descriptions are in your context until you call this.",
    inputSchema: z.object({
      name: z
        .string()
        .min(1)
        .max(64)
        .describe("The skill's name, exactly as listed in your instructions."),
    }),
    execute: async ({ name }): Promise<SkillResult> => {
      const skill = byName.get(name.trim().toLowerCase());
      if (skill === undefined) {
        const available = [...byName.keys()];
        return {
          ok: false,
          code: "skill_not_found",
          message:
            available.length === 0
              ? "This workspace has no skills. Do the task directly."
              : `No skill named "${name}". Use one of these exactly, or do the task directly.`,
          available,
          // Retryable: naming a listed skill on the next call is a correction the model can make.
          retryable: available.length > 0,
        };
      }
      onUse?.(skill.name);
      return {
        ok: true,
        name: skill.name,
        path: skill.path,
        instructions: skill.body,
      };
    },
  });
}
