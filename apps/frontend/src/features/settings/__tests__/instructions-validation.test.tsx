/**
 * Settings → Instructions surfaces a broken rule file — `rules-editor-model`'s first renderer.
 *
 * The page listed every discovered instruction file with a token estimate, and reported a problem only
 * when the gateway's own read failed. A file that reads fine and *parses* badly — an unclosed `---`
 * block, a frontmatter line that is not `key: value` — is loaded and silently does nothing, which is the
 * failure a page about instructions exists to catch.
 */
import { render, screen, waitFor } from "@testing-library/react";
import { beforeEach, expect, it, vi } from "vitest";

const getWorkspaceServicesClient = vi.hoisted(() => vi.fn());
vi.mock("@/lib/workspace-services-client", () => ({ getWorkspaceServicesClient }));

import { InstructionsPage } from "../pages/InstructionsPage";

function client(documents: { path: string; content?: string; error?: string }[]): unknown {
  return {
    listSessions: async () => [{ id: "s1", status: "active" }],
    getProjectRules: async () => ({
      active: true,
      sources: documents.map((document) => document.path),
      documents,
    }),
  };
}

beforeEach(() => {
  getWorkspaceServicesClient.mockReset();
});

it("reports a rule whose frontmatter never closes, instead of counting it as healthy", async () => {
  getWorkspaceServicesClient.mockResolvedValue(
    client([{ path: ".zoc/rules/style.md", content: "---\nname: style\nalways: true\n" }]),
  );
  render(<InstructionsPage />);

  await waitFor(() => {
    expect(screen.getByText(/missing its closing --- marker/)).toBeInTheDocument();
  });
});

it("names the line and column of a malformed frontmatter entry", async () => {
  getWorkspaceServicesClient.mockResolvedValue(
    client([{ path: "AGENTS.md", content: "---\nname: ok\nthis is not a pair\n---\nbody\n" }]),
  );
  render(<InstructionsPage />);

  await waitFor(() => {
    expect(screen.getByText(/key: value syntax\. \(line 3, column 1\)/)).toBeInTheDocument();
  });
});

it("leaves a well-formed file reported as what it contributes", async () => {
  getWorkspaceServicesClient.mockResolvedValue(
    client([{ path: "AGENTS.md", content: "---\nname: ok\n---\nJust prose.\n" }]),
  );
  render(<InstructionsPage />);

  await waitFor(() => {
    // Twice: the row's own figure and the card's total. What matters is that no error is claimed.
    expect(screen.getAllByText(/≈\d+ tokens/).length).toBeGreaterThan(0);
  });
  expect(screen.queryByText(/frontmatter/i)).not.toBeInTheDocument();
});
