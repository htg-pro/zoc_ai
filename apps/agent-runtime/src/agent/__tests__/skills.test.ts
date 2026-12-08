/**
 * Skills — P4 item 22.
 *
 * The loader is the half worth testing exhaustively, because every branch of it is a decision about
 * what reaches the prompt: a skill with no description is refused (nothing would select it), a
 * duplicate name is refused (the model could otherwise run instructions the user cannot locate), and a
 * missing `.zoc/skills` is the ordinary case rather than an error. The dispatcher gets one pass over
 * hit, miss, and the empty workspace.
 *
 * Feature: zoc-agent-chat-rebuild, P4 item 22 (R30.1, R32.5).
 */

import { describe, expect, it, vi } from "vitest";

import {
  discoverSkills,
  isValidSkillName,
  MAX_SKILL_BODY,
  parseFrontmatter,
  parseSkill,
  skillIndex,
  SKILLS_DIR,
  type Skill,
  type SkillsClient,
} from "../skills.ts";
import { createSkillTool, SKILL_TOOL } from "../../tools/skill.ts";

const GOOD = `---
name: commit-style
description: How this repository words its commit messages.
---

Use the imperative mood. Name the requirement in the body.
`;

/** A client over an in-memory workspace: paths to file contents. */
function clientOf(files: Record<string, string>, options: { listFails?: string } = {}): SkillsClient {
  return {
    list: async () =>
      options.listFails === undefined
        ? {
            ok: true as const,
            value: { entries: Object.keys(files).map((path) => ({ path })) },
          }
        : { ok: false as const, message: options.listFails },
    read: async (path: string) =>
      files[path] === undefined
        ? { ok: false as const, message: `no such file: ${path}` }
        : { ok: true as const, value: { content: files[path] } },
  };
}

describe("frontmatter", () => {
  it("reads the two fields and hands back the body", () => {
    const { fields, body } = parseFrontmatter(GOOD);
    expect(fields.name).toBe("commit-style");
    expect(fields.description).toBe("How this repository words its commit messages.");
    expect(body.startsWith("Use the imperative mood")).toBe(true);
  });

  it("treats a quoted value as the same value", () => {
    const { fields } = parseFrontmatter('---\nname: "quoted"\n---\nbody\n');
    expect(fields.name).toBe("quoted");
  });

  it("treats a file with no frontmatter as all body", () => {
    const { fields, body } = parseFrontmatter("just instructions\n");
    expect(fields).toEqual({});
    expect(body).toBe("just instructions");
  });

  it("survives CRLF and a BOM", () => {
    const { fields, body } = parseFrontmatter("﻿---\r\nname: win\r\ndescription: d\r\n---\r\nbody\r\n");
    expect(fields.name).toBe("win");
    expect(fields.description).toBe("d");
    expect(body).toBe("body");
  });
});

describe("one skill file", () => {
  it("loads", () => {
    const skill = parseSkill(`${SKILLS_DIR}/commit-style/SKILL.md`, GOOD) as Skill;
    expect(skill.name).toBe("commit-style");
    expect(skill.body).toContain("imperative mood");
  });

  it("falls back to the directory name", () => {
    const skill = parseSkill(
      `${SKILLS_DIR}/deploy-staging/SKILL.md`,
      "---\ndescription: Ship to staging.\n---\nsteps\n",
    ) as Skill;
    expect(skill.name).toBe("deploy-staging");
  });

  it("refuses a skill with no description", () => {
    // The description *is* the selector: a skill without one would be listed and never chosen.
    const problem = parseSkill(`${SKILLS_DIR}/x/SKILL.md`, "---\nname: x\n---\nbody\n");
    expect("reason" in problem && problem.reason).toMatch(/no description/);
  });

  it("refuses a skill with no instructions", () => {
    const problem = parseSkill(`${SKILLS_DIR}/x/SKILL.md`, "---\nname: x\ndescription: d\n---\n");
    expect("reason" in problem && problem.reason).toMatch(/no instructions/);
  });

  it("refuses a name that is a path or a sentence", () => {
    for (const name of ["../escape", "Deploy To Prod", "", "a".repeat(65)]) {
      expect(isValidSkillName(name)).toBe(false);
    }
    const problem = parseSkill(
      `${SKILLS_DIR}/x/SKILL.md`,
      `---\nname: ../escape\ndescription: d\n---\nbody\n`,
    );
    expect("reason" in problem && problem.reason).toMatch(/not a usable skill name/);
  });

  it("caps the body so one file cannot eat a context window", () => {
    const huge = `---\nname: big\ndescription: d\n---\n${"x".repeat(MAX_SKILL_BODY * 2)}`;
    const skill = parseSkill(`${SKILLS_DIR}/big/SKILL.md`, huge) as Skill;
    expect(skill.body.length).toBe(MAX_SKILL_BODY);
  });
});

describe("discovery", () => {
  it("loads every SKILL.md and ignores everything else in the directory", async () => {
    const catalogue = await discoverSkills(
      clientOf({
        [`${SKILLS_DIR}/commit-style/SKILL.md`]: GOOD,
        [`${SKILLS_DIR}/commit-style/reference.md`]: "not a skill",
        [`${SKILLS_DIR}/README.md`]: "not a skill either",
      }),
    );
    expect(catalogue.skills.map((skill) => skill.name)).toEqual(["commit-style"]);
    expect(catalogue.problems).toEqual([]);
  });

  it("keeps the first of two skills claiming one name and reports the second", async () => {
    const catalogue = await discoverSkills(
      clientOf({
        [`${SKILLS_DIR}/a-first/SKILL.md`]: "---\nname: dupe\ndescription: first\n---\nbody\n",
        [`${SKILLS_DIR}/b-second/SKILL.md`]: "---\nname: dupe\ndescription: second\n---\nbody\n",
      }),
    );
    expect(catalogue.skills).toHaveLength(1);
    expect(catalogue.skills[0]?.description).toBe("first");
    // Reported, not shadowed: `use_skill` must not run instructions the user cannot find.
    expect(catalogue.problems[0]?.reason).toMatch(/already uses the name/);
  });

  it("treats a workspace with no skills directory as having none", async () => {
    const catalogue = await discoverSkills(clientOf({}, { listFails: "no such directory" }));
    expect(catalogue.skills).toEqual([]);
    expect(catalogue.problems).toEqual([{ path: SKILLS_DIR, reason: "no such directory" }]);
  });

  it("reports an unreadable skill without losing the others", async () => {
    const client = clientOf({
      [`${SKILLS_DIR}/good/SKILL.md`]: GOOD,
      [`${SKILLS_DIR}/bad/SKILL.md`]: GOOD,
    });
    const failing: SkillsClient = {
      list: client.list,
      read: async (path: string) =>
        path.includes("/bad/")
          ? { ok: false as const, message: "permission denied" }
          : client.read(path),
    };
    const catalogue = await discoverSkills(failing);
    expect(catalogue.skills).toHaveLength(1);
    expect(catalogue.problems[0]?.reason).toBe("permission denied");
  });

  it("passes the Run id through, so an isolated Run reads its own worktree", async () => {
    const list = vi.fn(async () => ({ ok: true as const, value: { entries: [] } }));
    await discoverSkills({ list, read: async () => ({ ok: false as const, message: "x" }) }, {
      runId: "run_7",
    });
    expect(list).toHaveBeenCalledWith({ path: SKILLS_DIR, depth: 2, runId: "run_7" });
  });
});

describe("the prompt index", () => {
  const skills = [
    parseSkill(`${SKILLS_DIR}/commit-style/SKILL.md`, GOOD) as Skill,
  ];

  it("carries names and descriptions and no bodies", () => {
    const block = skillIndex(skills);
    expect(block).toContain("commit-style");
    expect(block).toContain("How this repository words its commit messages.");
    // The whole point of progressive disclosure: 33 skills must not cost 33 bodies.
    expect(block).not.toContain("imperative mood");
    expect(block).toContain(SKILL_TOOL);
  });

  it("says nothing at all when there are no skills", () => {
    expect(skillIndex([])).toBe("");
  });
});

describe(SKILL_TOOL, () => {
  const skills = [parseSkill(`${SKILLS_DIR}/commit-style/SKILL.md`, GOOD) as Skill];

  async function call(tool_: ReturnType<typeof createSkillTool>, name: string) {
    const execute = tool_.execute as (args: unknown, options: unknown) => Promise<
      Record<string, unknown>
    >;
    return execute({ name }, {});
  }

  it("returns the instructions for a listed skill", async () => {
    const seen: string[] = [];
    const result = await call(
      createSkillTool(skills, (name) => seen.push(name)),
      "commit-style",
    );
    expect(result.ok).toBe(true);
    expect(result.instructions).toContain("imperative mood");
    expect(seen).toEqual(["commit-style"]);
  });

  it("names what exists when the model guesses wrong", async () => {
    const result = await call(createSkillTool(skills), "commit");
    expect(result.ok).toBe(false);
    expect(result.code).toBe("skill_not_found");
    // A refusal the model can act on, rather than one it can only answer by guessing again.
    expect(result.available).toEqual(["commit-style"]);
    expect(result.retryable).toBe(true);
  });

  it("tells the model to get on with it when the workspace has no skills", async () => {
    const result = await call(createSkillTool([]), "anything");
    expect(result.ok).toBe(false);
    expect(result.retryable).toBe(false);
    expect(result.message).toMatch(/no skills/);
  });
});

describe("user skills (P4 item 22, second source)", () => {
  const USER_ROOT = "/home/u/.zoc-studio/skills";

  function withUser(
    workspaceFiles: Record<string, string>,
    userSkills: { dir: string; content: string }[],
  ): SkillsClient {
    return {
      ...clientOf(workspaceFiles),
      userSkills: async () => ({ ok: true as const, value: { root: USER_ROOT, skills: userSkills } }),
    };
  }

  it("loads both sources and tags each with where it came from", async () => {
    const catalogue = await discoverSkills(
      withUser({ [`${SKILLS_DIR}/repo-style/SKILL.md`]: GOOD }, [
        { dir: "my-notes", content: "---\nname: my-notes\ndescription: How I like things.\n---\nbody\n" },
      ]),
    );
    // `commit-style`, not `repo-style`: `GOOD`'s frontmatter names it, and frontmatter outranks the
    // directory.
    expect(catalogue.skills.map((skill) => [skill.name, skill.source])).toEqual([
      ["commit-style", "workspace"],
      ["my-notes", "user"],
    ]);
    // The user skill's path is absolute, as Desktop_Core reported the root: a workspace-relative path
    // would name a file that does not exist.
    expect(catalogue.skills[1]?.path).toBe(`${USER_ROOT}/my-notes/SKILL.md`);
  });

  it("lets the workspace win a name clash and says which file lost", async () => {
    const catalogue = await discoverSkills(
      withUser({ [`${SKILLS_DIR}/commit-style/SKILL.md`]: GOOD }, [
        { dir: "commit-style", content: "---\nname: commit-style\ndescription: Mine.\n---\nbody\n" },
      ]),
    );
    // The repository's copy is the one the team agreed on.
    expect(catalogue.skills).toHaveLength(1);
    expect(catalogue.skills[0]?.source).toBe("workspace");
    // And the shadowed one is reported, so "why is my skill not running here?" has an answer.
    expect(catalogue.problems[0]?.path).toBe(`${USER_ROOT}/commit-style/SKILL.md`);
    expect(catalogue.problems[0]?.reason).toMatch(/already uses the name/);
  });

  it("still loads user skills when the workspace has no skills directory", async () => {
    const catalogue = await discoverSkills({
      ...clientOf({}, { listFails: "no such directory" }),
      userSkills: async () => ({
        ok: true as const,
        value: { root: USER_ROOT, skills: [{ dir: "solo", content: "---\nname: solo\ndescription: d\n---\nbody\n" }] },
      }),
    });
    expect(catalogue.skills.map((skill) => skill.name)).toEqual(["solo"]);
  });

  it("does not report a bridge failure as a skill problem", async () => {
    const catalogue = await discoverSkills({
      ...clientOf({ [`${SKILLS_DIR}/repo-style/SKILL.md`]: GOOD }),
      userSkills: async () => ({ ok: false as const, message: "bridge unreachable" }),
    });
    // The endpoint answers an empty list for "you have none", so a failure means the bridge is down —
    // which every other part of the Run is already reporting. One outage, one message.
    expect(catalogue.skills).toHaveLength(1);
    expect(catalogue.problems).toEqual([]);
  });

  it("works for a client with no user-skills endpoint at all", async () => {
    const catalogue = await discoverSkills(clientOf({ [`${SKILLS_DIR}/repo-style/SKILL.md`]: GOOD }));
    expect(catalogue.skills.map((skill) => skill.source)).toEqual(["workspace"]);
  });
});
