/**
 * Settings → Extensions, the marketplace half — `lib/plugin-registry.ts`'s first surface.
 *
 * The page's "Browse marketplace" button was disabled with a title saying no registry is configured for
 * this build. One is: `public/plugins.json` ships with the app and `parseRegistry` is its parser. What
 * this pins is the part a catalogue gets wrong — that an entry with no published artifact says so rather
 * than offering an Install that cannot work, and that an unreadable registry reads as a failure to read
 * it rather than as an empty catalogue.
 */
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

vi.mock("@/lib/plugins", () => ({
  getPlugins: () => [],
  getPluginPersistenceState: () => ({ phase: "ready", reason: null, unsaved: false }),
  installPlugin: vi.fn(),
  reloadSavedPlugins: vi.fn(),
  retryPluginPersistence: vi.fn(),
  uninstallPlugin: vi.fn(),
  setPluginEnabled: vi.fn(),
  subscribePlugins: () => () => undefined,
  contributionStatuses: () => [],
}));

import { ExtensionsPage } from "../pages/ExtensionsPage";

const REGISTRY = [
  {
    id: "zoc.hello-world",
    name: "Hello World",
    description: "A tiny starter plugin.",
    author: "Zoc",
    version: "1.0.0",
    tags: ["starter"],
    downloadUrl: "",
    stars: 42,
    verified: true,
  },
  {
    id: "community.todo",
    name: "TODO Highlighter",
    description: "Surfaces TODO markers.",
    author: "community",
    version: "0.1.3",
    tags: ["editor"],
    downloadUrl: "https://example.test/todo.zip",
    stars: 5,
    verified: false,
  },
];

function answerWith(body: string, ok = true): void {
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => ({ ok, status: ok ? 200 : 404, text: async () => body })),
  );
}

beforeEach(() => {
  answerWith(JSON.stringify(REGISTRY));
});

afterEach(() => {
  vi.unstubAllGlobals();
});

it("opens the catalogue the app ships, and refuses to install what publishes nothing", async () => {
  render(<ExtensionsPage />);
  fireEvent.click(screen.getByRole("button", { name: "Browse marketplace" }));

  expect(await screen.findByText("Hello World")).toBeInTheDocument();
  const installs = screen.getAllByRole("button", { name: "Install" });

  // `downloadUrl: ""` — nothing to fetch, validate or unzip, so the control says so instead of failing.
  expect(installs[0]).toBeDisabled();
  expect(installs[0]).toHaveAttribute("title", expect.stringContaining("publishes no artifact"));
  // A URL alone does not establish a consent-gated, verified installer.
  expect(installs[1]).toBeDisabled();
  expect(installs[1]).toHaveAttribute(
    "title",
    expect.stringContaining("Marketplace downloads are unavailable"),
  );
});

it("filters the catalogue through the module's own rule", async () => {
  render(<ExtensionsPage />);
  fireEvent.change(screen.getByRole("textbox", { name: "Search installed extensions" }), {
    target: { value: "todo" },
  });
  fireEvent.click(screen.getByRole("button", { name: "Browse marketplace" }));

  expect(await screen.findByText("TODO Highlighter")).toBeInTheDocument();
  expect(screen.queryByText("Hello World")).not.toBeInTheDocument();
});

it("says the registry could not be read rather than drawing an empty catalogue", async () => {
  answerWith("", false);
  render(<ExtensionsPage />);
  fireEvent.click(screen.getByRole("button", { name: "Browse marketplace" }));

  await waitFor(() => {
    expect(screen.getByRole("alert")).toHaveTextContent(/could not be read/);
  });
});
