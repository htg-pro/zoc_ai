import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { __resetTrustForTests, setCapability, setTrustWorkspace } from "@/lib/trust";
import { GitHubPrControls } from "../GitHubPrControls";

const { invoke, isTauri, copyText } = vi.hoisted(() => ({
  invoke: vi.fn(),
  isTauri: vi.fn(),
  copyText: vi.fn(),
}));
vi.mock("@tauri-apps/api/core", () => ({ invoke }));
vi.mock("@/lib/tauri-bridge", () => ({ isTauri }));
vi.mock("@/lib/clipboard", () => ({ copyText }));

const draft = {
  repository: "project/sample",
  head: "topic",
  base: "main",
  title: "Fix parser",
  body: "Description",
};
const review = {
  id: "review-identity",
  destination: "https://api.github.com/repos/project/sample/pulls",
  draft,
};
const receipt = { number: 42, url: "https://github.com/project/sample/pull/42" };

beforeEach(() => {
  vi.resetAllMocks();
  isTauri.mockReturnValue(true);
  setTrustWorkspace("/work");
  invoke.mockImplementation(async (command) => {
    if (command === "github_pr_status") return { configured: true, reason: null };
    if (command === "github_pr_preview") return review;
    if (command === "github_pr_publish") return receipt;
  });
});

afterEach(() => __resetTrustForTests());

function mount() {
  const view = render(<GitHubPrControls workspaceRoot="/work" currentBranch="topic" />);
  const details = screen.getByText("GitHub pull request").parentElement as HTMLDetailsElement;
  details.open = true;
  fireEvent(details, new Event("toggle"));
  return view;
}

async function preview() {
  fireEvent.change(screen.getByLabelText("GitHub repository"), {
    target: { value: draft.repository },
  });
  fireEvent.change(screen.getByLabelText("Published base branch"), {
    target: { value: draft.base },
  });
  fireEvent.change(screen.getByLabelText("Pull request title"), { target: { value: draft.title } });
  fireEvent.change(screen.getByLabelText("Pull request description"), {
    target: { value: draft.body },
  });
  const button = screen.getByRole("button", { name: "Review pull request" });
  await waitFor(() => expect(button).toBeEnabled());
  fireEvent.click(button);
  return screen.findByRole("button", { name: "Publish pull request" });
}

it("locally previews the exact data and publishes only after a separate click", async () => {
  mount();
  const publish = await preview();
  expect(invoke).toHaveBeenCalledWith("github_pr_preview", { expectedRoot: "/work", draft });
  expect(screen.getByText("project/sample")).toBeInTheDocument();
  expect(screen.getByText("Head branch").nextElementSibling).toHaveTextContent("topic");
  expect(screen.getByText("Base branch").nextElementSibling).toHaveTextContent("main");
  expect(screen.getByText(/Send these fields to https:\/\/api\.github\.com/)).toBeInTheDocument();
  expect(invoke.mock.calls.some(([name]) => name === "github_pr_publish")).toBe(false);
  fireEvent.click(publish);
  expect(await screen.findByText(receipt.url)).toBeInTheDocument();
  const publications = invoke.mock.calls.filter(([name]) => name === "github_pr_publish");
  expect(publications).toEqual([
    ["github_pr_publish", { expectedRoot: "/work", reviewId: review.id }],
  ]);
});

it("shows invisible marks and distinguishes visually identical Unicode branch spellings", async () => {
  const head = "Caf\u00e9/\u200btopic\u202e";
  const base = "Cafe\u0301/main";
  invoke.mockImplementation(async (command) => {
    if (command === "github_pr_status") return { configured: true, reason: null };
    if (command === "github_pr_preview") return { ...review, draft: { ...draft, head, base } };
    if (command === "github_pr_publish") return receipt;
  });
  mount();
  const publish = await preview();
  expect(screen.getByText("Café/\\u{200B}topic\\u{202E}")).toBeInTheDocument();
  expect(screen.getByLabelText("Exact head branch spelling")).toHaveTextContent(
    "Caf\\u{E9}/\\u{200B}topic\\u{202E}",
  );
  expect(screen.getByLabelText("Exact base branch spelling")).toHaveTextContent(
    "Cafe\\u{301}/main",
  );
  expect(screen.queryByText(head)).toBeNull();
  fireEvent.click(publish);
  expect(await screen.findByText(receipt.url)).toBeInTheDocument();
  expect(invoke).toHaveBeenCalledWith("github_pr_publish", {
    expectedRoot: "/work",
    reviewId: review.id,
  });
});

it("discards a reviewed payload when a field changes", async () => {
  mount();
  await preview();
  fireEvent.change(screen.getByLabelText("Pull request title"), { target: { value: "Changed" } });
  expect(invoke).toHaveBeenCalledWith("github_pr_discard", { reviewId: review.id });
  expect(screen.queryByRole("button", { name: "Publish pull request" })).toBeNull();
  expect(invoke.mock.calls.some(([name]) => name === "github_pr_publish")).toBe(false);
});

it("honors current workspace network permission at confirmation", async () => {
  mount();
  const publish = await preview();
  act(() => setCapability("allowNetwork", false));
  expect(screen.getByText("Network access is off in Settings → Permissions.")).toBeInTheDocument();
  expect(publish).toBeDisabled();
  fireEvent.click(publish);
  expect(invoke.mock.calls.some(([name]) => name === "github_pr_publish")).toBe(false);
});

it("reports native failure and requires a new review before another attempt", async () => {
  const failure = "GitHub may have received the request. Check the repository before trying again.";
  invoke.mockImplementation(async (command) => {
    if (command === "github_pr_status") return { configured: true, reason: null };
    if (command === "github_pr_preview") return review;
    if (command === "github_pr_publish") throw failure;
  });
  mount();
  fireEvent.click(await preview());
  expect(await screen.findByRole("alert")).toHaveTextContent(failure);
  expect(screen.queryByRole("button", { name: "Publish pull request" })).toBeNull();
  expect(invoke.mock.calls.filter(([name]) => name === "github_pr_publish")).toHaveLength(1);
});

it("shows native offline refusal and never reads or stores a token in browser preview", async () => {
  invoke.mockResolvedValue({ configured: true, reason: "Offline mode refused outbound access." });
  const mounted = mount();
  expect(await screen.findByText("Offline mode refused outbound access.")).toBeInTheDocument();
  expect(screen.getByRole("button", { name: "Review pull request" })).toBeDisabled();
  mounted.unmount();
  invoke.mockClear();
  isTauri.mockReturnValue(false);
  mount();
  expect(
    screen.getByText("GitHub pull requests require the installed desktop app."),
  ).toBeInTheDocument();
  expect(screen.queryByLabelText("GitHub personal access token")).toBeNull();
  expect(invoke).not.toHaveBeenCalled();
});
