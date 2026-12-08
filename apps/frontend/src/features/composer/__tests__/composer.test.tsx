/**
 * The shared composer — the renderer for the six logic modules the rebuild left orphaned.
 *
 * What is asserted here is the wiring, not the rules: that `@` opens the popover the mention index
 * ranked, that Enter inserts the token *and* registers the context file (a mention with no attachment
 * behind it reaches the model as prose), that `/` resolves a slash command, and that the submission gate
 * is consulted before the screen's action is called. The rules themselves already have property tests —
 * duplicating them here would be a second, weaker copy.
 */

import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const attachMentioned = vi.fn();
vi.mock("@/screens/working-page-actions", () => ({ attachMentioned }));

vi.mock("@/shell/tree-store", () => ({
  readTree: () => ({ root: "/w", nodes: [], expanded: {} }),
  useTree: () => ({ root: "/w", nodes: [], expanded: {}, loading: false, error: null }),
  filePaths: () => ["/w/src/app.ts", "/w/README.md"],
}));

vi.mock("@/shell/open-file", () => ({ useCurrentFile: () => null }));

const { Composer } = await import("@/features/composer/Composer");
const mentionModule = await import("@/features/composer/mention-candidates");

function mount(overrides: Partial<React.ComponentProps<typeof Composer>> = {}) {
  const props: React.ComponentProps<typeof Composer> = {
    value: "",
    onChange: vi.fn(),
    onSubmit: vi.fn(),
    onAttach: vi.fn(),
    attachments: [],
    onRemoveAttachment: vi.fn(),
    mode: "agent",
    onModeChange: vi.fn(),
    approvals: "ask",
    workspaceRoot: "/w",
    placeholder: "Ask",
    ariaLabel: "Ask",
    ...overrides,
  };
  render(<Composer {...props} />);
  return props;
}

const box = (): HTMLTextAreaElement => screen.getByRole("textbox", { name: "Ask" });

beforeEach(() => {
  vi.clearAllMocks();
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("mentions", () => {
  it("shows candidates that finish loading after the search debounce", async () => {
    vi.useFakeTimers();
    let resolve!: (value: Awaited<ReturnType<typeof mentionModule.mentionCandidates>>) => void;
    const pending = new Promise<Awaited<ReturnType<typeof mentionModule.mentionCandidates>>>(
      (done) => {
        resolve = done;
      },
    );
    vi.spyOn(mentionModule, "mentionCandidates").mockReturnValueOnce(pending);
    mount({ value: "@app" });
    box().setSelectionRange(4, 4);
    fireEvent.select(box());
    await act(async () => {
      await vi.advanceTimersByTimeAsync(100);
    });
    expect(screen.queryByRole("option")).not.toBeInTheDocument();
    await act(async () => {
      resolve([
        {
          id: "file:/w/src/app.ts",
          category: "files",
          ref: "src/app.ts",
          label: "app.ts",
          estimatedTokens: 0,
        },
      ]);
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(100);
    });
    expect(screen.getByRole("option", { name: "app.ts" })).toBeInTheDocument();
  });
  it("opens on @, ranks with the index, and inserts the workspace-relative token", async () => {
    const props = mount({ value: "@app" });
    // The caret has to be inside the token for `detectMentionQuery` to see it, which is what a real
    // keystroke does — `fireEvent.change` does not move it.
    box().setSelectionRange(4, 4);
    fireEvent.select(box());

    const row = await waitFor(() => screen.getByRole("option", { name: /app\.ts/ }));
    expect(row).toBeInTheDocument();
    // README does not match the subsequence rule for "app", so it is not offered.
    expect(screen.queryByRole("option", { name: /README/ })).not.toBeInTheDocument();

    fireEvent.keyDown(box(), { key: "Enter" });
    expect(props.onChange).toHaveBeenCalledWith("@src/app.ts ");
    // The other half: without this the token is five characters of path, not the file.
    expect(attachMentioned).toHaveBeenCalledWith("/w/src/app.ts", "src/app.ts");
  });

  it("does not open on an @ inside a word", async () => {
    mount({ value: "mail me@example.com" });
    box().setSelectionRange(19, 19);
    fireEvent.select(box());

    await waitFor(() => {
      expect(screen.queryByRole("listbox")).not.toBeInTheDocument();
    });
  });
});

describe("slash commands", () => {
  it("lists them on / and resolves the picked one, mode included", async () => {
    const props = mount({ value: "/fi" });
    box().setSelectionRange(3, 3);
    fireEvent.select(box());

    fireEvent.click(await waitFor(() => screen.getByRole("option", { name: /\/fix/ })));
    expect(props.onChange).toHaveBeenCalledWith(expect.stringContaining("Fix all lint errors"));
    // `/fix` is an Agent command; `/explain` is an Ask one. The command carries the mode it needs.
    expect(props.onModeChange).toHaveBeenCalledWith("agent");
  });
});

describe("the submission gate", () => {
  it("does not send when Enter confirms an IME composition", () => {
    const props = mount({ value: "hello" });
    fireEvent.keyDown(box(), { key: "Enter", isComposing: true });
    fireEvent.keyDown(box(), { key: "Enter", keyCode: 229 });
    expect(props.onSubmit).not.toHaveBeenCalled();
    fireEvent.keyDown(box(), { key: "Enter" });
    expect(props.onSubmit).toHaveBeenCalledTimes(1);
  });
  it("refuses Agent mode with no folder open, and says which mode to pick", () => {
    const props = mount({ value: "do it", workspaceRoot: null });

    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    expect(props.onSubmit).not.toHaveBeenCalled();
    expect(screen.getByRole("alert")).toHaveTextContent(/needs a folder open/);
  });

  it("says nothing about an empty draft — the control is simply inert", () => {
    const props = mount({ value: "" });

    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    expect(props.onSubmit).not.toHaveBeenCalled();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("sends once permitted", () => {
    const props = mount({ value: "do it" });

    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    expect(props.onSubmit).toHaveBeenCalledTimes(1);
  });

  it("keeps the send button disabled while the screen is blocked for its own reason", () => {
    const props = mount({ value: "do it", blocked: "Load a model first." });
    const send = screen.getByRole("button", { name: "Send" });

    expect(send).toBeDisabled();
    expect(send).toHaveAttribute("title", "Load a model first.");
    expect(props.onSubmit).not.toHaveBeenCalled();
  });
});

describe("the queue count", () => {
  it("can send queued text after completion without typing a new draft", () => {
    const props = mount({ value: "", queued: 1, queuedText: "run the tests" });
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    expect(props.onSubmit).toHaveBeenCalledTimes(1);
  });
  it("shows how many messages are waiting for the run to end", () => {
    mount({ value: "", live: true, queued: 2 });
    expect(screen.getByTitle("2 waiting for the run to end")).toHaveTextContent("+2");
  });
});
