import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const actions = vi.hoisted(() => ({
  pin: vi.fn(),
  rename: vi.fn(),
  archive: vi.fn(),
  export: vi.fn(),
}));
vi.mock("@/shell/sessions-store", () => ({
  useSessions: () => ({ sessions: [], group: "work", moreWorkspaces: 0, error: null }),
  pinConversation: actions.pin,
  renameConversation: actions.rename,
  archiveConversation: actions.archive,
  exportConversation: actions.export,
}));

import { Sidebar, type SidebarSession } from "../Sidebar";
import { useLayout } from "../layout";

const rows: SidebarSession[] = [
  {
    id: "s1",
    title: "Parser discussion",
    kind: "session",
    state: "idle",
    meta: "work · today",
    pinned: false,
    archived: false,
  },
  {
    id: "s2",
    title: "Archived discussion",
    kind: "session",
    state: "idle",
    meta: "work · yesterday",
    pinned: false,
    archived: true,
  },
];

beforeEach(() => {
  vi.clearAllMocks();
  useLayout.setState({ sidebarCollapsed: false });
  actions.pin.mockResolvedValue(undefined);
  actions.rename.mockResolvedValue(undefined);
  actions.archive.mockResolvedValue(undefined);
});

describe("durable session sidebar", () => {
  it("hides archived sessions until that filter is selected and allows restore", async () => {
    render(<Sidebar sessions={rows} />);
    expect(screen.queryByRole("button", { name: /idle ·\s*Archived discussion/u })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Filter sessions" }));
    fireEvent.click(await screen.findByRole("button", { name: "Archived" }));
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Filter sessions" })).toHaveFocus(),
    );
    expect(
      screen.getByRole("button", { name: /idle ·\s*Archived discussion/u }),
    ).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Actions for Archived discussion" }));
    fireEvent.click(await screen.findByRole("button", { name: "Restore session" }));
    await waitFor(() => expect(actions.archive).toHaveBeenCalledWith("s2", false));
  });

  it("renames through an accessible focused dialog and closes after a successful save", async () => {
    render(<Sidebar sessions={rows} />);
    fireEvent.click(screen.getByRole("button", { name: "Actions for Parser discussion" }));
    fireEvent.click(await screen.findByRole("button", { name: "Rename session" }));
    const dialog = await screen.findByRole("dialog", { name: "Rename session" });
    const input = screen.getByRole("textbox", { name: "Session title" });
    await waitFor(() => expect(document.activeElement).toBe(input));
    expect(dialog.contains(input)).toBe(true);
    fireEvent.change(input, { target: { value: "Rename parser" } });
    fireEvent.click(screen.getByRole("button", { name: "Save title" }));
    await waitFor(() =>
      expect(screen.queryByRole("dialog", { name: "Rename session" })).toBeNull(),
    );
    expect(actions.rename).toHaveBeenCalledWith("s1", "Rename parser");
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Actions for Parser discussion" })).toHaveFocus(),
    );
  });

  it("leaves a failed rename open with its error and preserves the typed title", async () => {
    actions.rename.mockRejectedValue(new Error("Session metadata could not be saved."));
    render(<Sidebar sessions={rows} />);
    fireEvent.click(screen.getByRole("button", { name: "Actions for Parser discussion" }));
    fireEvent.click(await screen.findByRole("button", { name: "Rename session" }));
    const input = await screen.findByRole("textbox", { name: "Session title" });
    fireEvent.change(input, { target: { value: "Retry this title" } });
    fireEvent.click(screen.getByRole("button", { name: "Save title" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Session metadata could not be saved.",
    );
    expect(input).toHaveValue("Retry this title");
    expect(screen.getByRole("dialog", { name: "Rename session" })).toBeInTheDocument();
  });

  it("runs pin on a session identity and exposes a failed action after the menu closes", async () => {
    actions.pin.mockRejectedValue(new Error("disk full"));
    render(<Sidebar sessions={rows} />);
    fireEvent.click(screen.getByRole("button", { name: "Actions for Parser discussion" }));
    fireEvent.click(await screen.findByRole("button", { name: "Pin session" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("disk full");
    expect(actions.pin).toHaveBeenCalledWith("s1", true);
  });

  it("searches visible session titles without revealing an archived match", async () => {
    render(<Sidebar sessions={rows} />);
    fireEvent.click(screen.getByRole("button", { name: "Search sessions" }));
    const input = screen.getByRole("textbox", { name: "Search sessions" });
    fireEvent.change(input, { target: { value: "Archived" } });
    expect(screen.queryByRole("button", { name: /idle ·\s*Archived discussion/u })).toBeNull();
    expect(screen.getByText("No session here matches that filter.")).toBeInTheDocument();
  });
});
