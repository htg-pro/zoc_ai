/**
 * Settings → Skills — P4 item 22, renderer half.
 *
 * The loader is Agent_Runtime's (`agent/__tests__/skills.test.ts` covers it). What this asserts is what
 * only the page can get wrong: that a refused skill is *shown* rather than dropped — the failure mode of
 * a skill system is a skill that silently does nothing — and that an unreachable runtime reads as "not
 * connected" instead of "no skills", because only one of those is the user's to fix.
 *
 * Feature: zoc-agent-chat-rebuild, P4 item 22 (R30.1).
 */
import { render, screen, waitFor } from "@testing-library/react";
import { beforeEach, expect, it, vi } from "vitest";

const fetchSkills = vi.hoisted(() => vi.fn());

vi.mock("@/lib/skills-client", () => ({ fetchSkills }));

import { SkillsPage } from "../pages/SkillsPage";

beforeEach(() => {
  fetchSkills.mockReset();
});

it("lists a loaded skill with its description", async () => {
  fetchSkills.mockResolvedValue({
    skills: [
      {
        name: "commit-style",
        description: "How this repository words its commit messages.",
        path: ".zoc/skills/commit-style/SKILL.md",
        source: "workspace",
      },
      {
        name: "my-notes",
        description: "How I like things.",
        path: "/home/u/.zoc-studio/skills/my-notes/SKILL.md",
        source: "user",
      },
    ],
    problems: [],
  });
  render(<SkillsPage />);
  await waitFor(() => {
    expect(screen.getByText("commit-style")).toBeTruthy();
  });
  expect(screen.getByText("How this repository words its commit messages.")).toBeTruthy();
  // Both sources on one list, each saying which directory it came from (P4 item 22).
  expect(screen.getByText("my-notes")).toBeTruthy();
  expect(screen.getByText("workspace")).toBeTruthy();
  expect(screen.getByText("user")).toBeTruthy();
});

it("explains a personal skill that a workspace skill shadowed", async () => {
  fetchSkills.mockResolvedValue({
    skills: [
      {
        name: "commit-style",
        description: "The repository's version.",
        path: ".zoc/skills/commit-style/SKILL.md",
        source: "workspace",
      },
    ],
    problems: [
      {
        path: "/home/u/.zoc-studio/skills/commit-style/SKILL.md",
        reason: 'another skill already uses the name "commit-style".',
      },
    ],
  });
  render(<SkillsPage />);
  await waitFor(() => {
    expect(screen.getByText("/home/u/.zoc-studio/skills/commit-style/SKILL.md")).toBeTruthy();
  });
  // The answer to "why is my skill not running in this project?", on the page rather than in a log.
  expect(screen.getByText(/already uses the name/)).toBeTruthy();
});

it("shows a refused skill and why, rather than dropping it", async () => {
  fetchSkills.mockResolvedValue({
    skills: [],
    problems: [{ path: ".zoc/skills/broken/SKILL.md", reason: "no description in the frontmatter." }],
  });
  render(<SkillsPage />);
  await waitFor(() => {
    expect(screen.getByText(".zoc/skills/broken/SKILL.md")).toBeTruthy();
  });
  expect(screen.getByText("no description in the frontmatter.")).toBeTruthy();
  expect(screen.getByText("Not loaded")).toBeTruthy();
});

it("tells the user where to put one when the workspace has none", async () => {
  fetchSkills.mockResolvedValue({ skills: [], problems: [] });
  render(<SkillsPage />);
  await waitFor(() => {
    expect(screen.getByText("No skills in this workspace")).toBeTruthy();
  });
  expect(screen.getByText(/\.zoc\/skills\/<name>\/SKILL\.md/)).toBeTruthy();
});

it("distinguishes an unreachable runtime from an empty workspace", async () => {
  fetchSkills.mockResolvedValue(null);
  render(<SkillsPage />);
  await waitFor(() => {
    expect(screen.getByText("Agent_Runtime is not reachable")).toBeTruthy();
  });
  // Not "no skills": the workspace may be full of them, and the remedy is on a different page.
  expect(screen.queryByText("No skills in this workspace")).toBeNull();
});
