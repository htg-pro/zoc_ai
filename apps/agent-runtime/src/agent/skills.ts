/**
 * Skills — P4 item 22, and the last of the three subsystems `SkillsPage.tsx` said did not exist.
 *
 * Feature: zoc-agent-chat-rebuild, P4 item 22 (R30.1, R30.3).
 *
 * ## What a skill is here
 *
 * A directory under `.zoc/skills/` holding a `SKILL.md`: frontmatter naming it and saying when to use
 * it, then a body of instructions. Nothing else. A skill is *prose the model follows*, not a program —
 * which is why this module is a loader and an index, and why there is no execution engine below it.
 *
 * ## Progressive disclosure, because the alternative does not fit
 *
 * The design's 33 cards, inlined into every system prompt, would be tens of thousands of tokens spent
 * before the user has typed anything — on a 30B local model with an 8k window that is the whole budget.
 * So two stages, which is the only part of this worth calling a design:
 *
 * 1. {@link skillIndex} puts one line per skill — name and description — into the instructions. Cheap
 *    enough to always carry, and enough for the model to know what exists.
 * 2. `use_skill` (see `tools/skill.ts`) returns one skill's body, on demand, as a tool result.
 *
 * A skill therefore costs its description until the moment it is used.
 *
 * ## Why discovery goes through the workspace tools
 *
 * `list` and `read` on {@link SkillsClient} are the same jailed, audited calls a tool makes, so a skill
 * cannot be loaded from outside the workspace and an isolated Run reads the skills in *its* worktree.
 * Rules discovery has its own Workspace_Services endpoint; skills do not need one, and adding a second
 * discovery path to keep in sync would buy nothing.
 *
 * ## What this deliberately does not do
 *
 * * **No user-level skills yet.** `~/.zoc-studio/skills` is outside every workspace jail, so reading it
 *   needs a Desktop_Core command rather than a workspace call. Workspace skills are the case that ships
 *   with a repository and can be reviewed in a pull request.
 * * **No frontmatter beyond `name` and `description`.** Allowed tools, models and argument hints are all
 *   plausible fields, and each one is a promise something has to keep. These two are read by the index
 *   and the tool, so they are the two that exist.
 */

/** Where a skill came from. Workspace skills ship with the repository; user skills follow the person. */
export type SkillSource = "workspace" | "user";

/** One loaded skill. */
export interface Skill {
  readonly source: SkillSource;
  /** Slug the model calls it by. From frontmatter when present, else the directory name. */
  readonly name: string;
  /** One line on when to use it. This is what reaches the prompt. */
  readonly description: string;
  /** Workspace-relative path of the `SKILL.md`. */
  readonly path: string;
  /** The instructions, frontmatter stripped. Returned by `use_skill`, never put in the prompt. */
  readonly body: string;
}

/** A skill directory that could not be loaded, and why. Surfaced rather than silently dropped. */
export interface SkillProblem {
  readonly path: string;
  readonly reason: string;
}

export interface SkillCatalogue {
  readonly skills: readonly Skill[];
  readonly problems: readonly SkillProblem[];
}

/** Where a workspace keeps them, beside `.zoc/rules`. */
export const SKILLS_DIR = ".zoc/skills";

/** Longest body a skill may contribute, so one file cannot eat a context window. */
export const MAX_SKILL_BODY = 32_000;

/** Most skills one workspace may offer. The index is in every prompt, so its size is a real cost. */
export const MAX_SKILLS = 64;

/** The listing depth `.zoc/skills/<name>/SKILL.md` needs, and no more. */
const LIST_DEPTH = 2;

/**
 * The workspace calls discovery needs. Structural, so `WorkspaceClient` satisfies it and a test
 * satisfies it with an object literal — the same seam `RulesDiscoveryClient` uses.
 */
export interface SkillsClient {
  list(request: {
    path?: string;
    depth?: number;
    runId?: string;
  }): Promise<
    | { readonly ok: true; readonly value: { readonly entries: readonly { readonly path: string }[] } }
    | { readonly ok: false; readonly message: string }
  >;
  read(
    path: string,
    runId?: string,
  ): Promise<
    | { readonly ok: true; readonly value: { readonly content: string } }
    | { readonly ok: false; readonly message: string }
  >;
  /**
   * The user's own skills, through Desktop_Core's fixed `/user/skills` endpoint.
   *
   * Optional, because a test that only cares about workspace skills should not have to stub it — and
   * because the catalogue route's client has one while a hypothetical caller without a bridge would not.
   */
  userSkills?(): Promise<
    | {
        readonly ok: true;
        readonly value: {
          readonly root: string;
          readonly skills: readonly { readonly dir: string; readonly content: string }[];
        };
      }
    | { readonly ok: false; readonly message: string }
  >;
}

/** `.zoc/skills/foo/SKILL.md` → `foo`. */
function directoryName(path: string): string {
  const parts = path.split("/").filter(Boolean);
  return parts[parts.length - 2] ?? "";
}

/**
 * A name the model can type unambiguously: lowercase, digits, dash.
 *
 * Enforced rather than trusted, because the name is a tool argument and a skill called
 * `../../etc/passwd` or `Deploy To Prod` would either be unreachable or be a path. Rejected skills are
 * reported as problems, so a bad name is visible rather than missing.
 */
export function isValidSkillName(name: string): boolean {
  return /^[a-z0-9][a-z0-9-]{0,63}$/.test(name);
}

/**
 * Split a `SKILL.md` into its frontmatter map and its body.
 *
 * A deliberately small parser: `key: value` lines between `---` fences, no nesting, no lists, no YAML.
 * Frontmatter here carries two strings; pulling in a YAML dependency to read them would be a build edge
 * for a feature that does not use it, and a permissive parser invites fields nothing implements.
 */
export function parseFrontmatter(text: string): {
  readonly fields: Readonly<Record<string, string>>;
  readonly body: string;
} {
  const normalised = text.replace(/^﻿/, "");
  const match = /^---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(normalised);
  if (match === null) return { fields: {}, body: normalised.trim() };
  const fields: Record<string, string> = {};
  for (const line of (match[1] ?? "").split(/\r?\n/)) {
    const separator = line.indexOf(":");
    if (separator <= 0) continue;
    const key = line.slice(0, separator).trim().toLowerCase();
    // Quotes stripped so `name: "foo"` and `name: foo` mean the same thing, which is what someone
    // writing this by hand will expect.
    const value = line
      .slice(separator + 1)
      .trim()
      .replace(/^["']|["']$/g, "");
    if (key.length > 0) fields[key] = value;
  }
  return { fields, body: normalised.slice(match[0].length).trim() };
}

/** Load one `SKILL.md`. Answers the skill or the reason it is not one. */
export function parseSkill(
  path: string,
  text: string,
  source: SkillSource = "workspace",
): Skill | SkillProblem {
  const { fields, body } = parseFrontmatter(text);
  const name = (fields.name ?? directoryName(path)).trim().toLowerCase();
  if (!isValidSkillName(name)) {
    return {
      path,
      reason: `"${name}" is not a usable skill name (lowercase letters, digits and dashes).`,
    };
  }
  const description = (fields.description ?? "").trim();
  if (description.length === 0) {
    // Refused rather than defaulted: the description *is* what the model selects on, and a skill with
    // none is a skill that will never be chosen — better to say so than to list it silently.
    return { path, reason: "no description in the frontmatter, so nothing would know when to use it." };
  }
  if (body.length === 0) {
    return { path, reason: "the file has frontmatter and no instructions." };
  }
  return {
    source,
    name,
    description,
    path,
    body: body.slice(0, MAX_SKILL_BODY),
  };
}

function isSkill(value: Skill | SkillProblem): value is Skill {
  return (value as Skill).body !== undefined;
}

/**
 * Find and load every skill this Run can see: the workspace's, then the user's.
 *
 * ## Two sources, and workspace wins
 *
 * `.zoc/skills` ships with the repository and can be reviewed in a pull request; `~/.zoc-studio/skills`
 * follows the person across every project. When both define one name the workspace's wins, because that
 * is the copy the team agreed on — and the shadowed user skill is *reported* rather than dropped
 * silently, so "why is my skill not running here?" has an answer on the page.
 *
 * A listing failure is one problem entry, not a throw: a Run whose skills could not be read is a Run
 * without skills, and failing it would make adding a skill directory a risk.
 */
export async function discoverSkills(
  client: SkillsClient,
  options: { readonly runId?: string } = {},
): Promise<SkillCatalogue> {
  const skills: Skill[] = [];
  const problems: SkillProblem[] = [];
  const seen = new Set<string>();

  /** Take a loaded skill unless its name is already claimed. */
  const accept = (loaded: Skill | SkillProblem, path: string): void => {
    if (!isSkill(loaded)) {
      problems.push(loaded);
      return;
    }
    if (seen.has(loaded.name)) {
      problems.push({ path, reason: `another skill already uses the name "${loaded.name}".` });
      return;
    }
    seen.add(loaded.name);
    skills.push(loaded);
  };

  const listing = await client.list({
    path: SKILLS_DIR,
    depth: LIST_DEPTH,
    ...(options.runId === undefined ? {} : { runId: options.runId }),
  });
  if (listing.ok) {
    const files = listing.value.entries
      .map((entry) => entry.path)
      .filter((path) => path.endsWith("/SKILL.md"))
      .sort()
      .slice(0, MAX_SKILLS);
    for (const path of files) {
      const read = await client.read(path, options.runId);
      if (!read.ok) {
        problems.push({ path, reason: read.message });
        continue;
      }
      accept(parseSkill(path, read.value.content, "workspace"), path);
    }
  } else {
    // A workspace with no `.zoc/skills` is the ordinary case and lands here too. It is reported as a
    // problem on the catalogue and nowhere else — the page can say "none", and the prompt says nothing.
    problems.push({ path: SKILLS_DIR, reason: listing.message });
  }

  // Second, so the loop above has already claimed every workspace name.
  if (client.userSkills !== undefined) {
    const user = await client.userSkills();
    if (user.ok) {
      for (const entry of user.value.skills.slice(0, MAX_SKILLS)) {
        // The displayed path is the user root as Desktop_Core reported it, so a shadowed skill's row
        // says *which* file lost — a workspace-relative path would name a file that does not exist.
        const path = `${user.value.root}/${entry.dir}/SKILL.md`;
        accept(parseSkill(path, entry.content, "user"), path);
      }
    }
    // A failed read is deliberately not a problem entry: unlike `.zoc/skills`, this endpoint answers an
    // empty list for "you have none", so a failure here means the bridge is down — which every other
    // part of the Run is already reporting.
  }

  return { skills, problems };
}

/**
 * The block appended to the system instructions: one line per skill, and no bodies.
 *
 * Empty string when there are none, so a workspace without skills carries no wording about a feature it
 * does not use.
 */
export function skillIndex(skills: readonly Skill[]): string {
  if (skills.length === 0) return "";
  const lines = skills.map((skill) => `- \`${skill.name}\` — ${skill.description}`);
  return [
    "## Skills",
    "",
    "This workspace provides the skills below. Each is a set of instructions written for a specific",
    "task. When one matches what you are doing, call `use_skill` with its name and follow what it",
    "returns; the instructions are not included here.",
    "",
    ...lines,
  ].join("\n");
}
