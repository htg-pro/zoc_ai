/**
 * `use_skill`'s descriptor — P4 item 22.
 *
 * Feature: zoc-agent-chat-rebuild, P4 item 22 (R26.2).
 *
 * Split from `tools/skill.ts` so the registry can list the tool without importing the module that
 * builds it. `skill.ts` imports `agent/skills.ts` for its `Skill` type, `agent/skills.ts` is loaded by
 * the composition root, and the registry is imported by `agent/build-agent.ts`: keeping the descriptor
 * here leaves the registry's import graph a tree rather than a cycle through the agent.
 *
 * `subagent.ts` does not need this because its descriptor has no such edge — it is the difference
 * between two files, not an inconsistency.
 */

import type { Tool } from "ai";

import { SKILL_TOOL } from "./skill.ts";
import type { ToolDescriptor } from "./registry.ts";

export { SKILL_TOOL };

export function skillDescriptor(skill: Tool | null): ToolDescriptor {
  return {
    name: SKILL_TOOL,
    // `read`: it returns text from a file in this workspace, which is `workspace_read`'s privilege.
    kind: "read",
    description:
      "Load one of this workspace's skills — a set of instructions for a specific task — and follow " +
      "what it returns.",
    tool: skill,
  };
}
