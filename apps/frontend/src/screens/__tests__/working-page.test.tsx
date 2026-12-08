import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { readyStatus } from "./llama-status";

/* The Working Page's surface — 02-main-screens.md §2.2's acceptance list, which is three
 * claims: "keyboard-only flow works (Tab reaches every control, Cmd/Ctrl+Enter also
 * sends)", "composer state survives route change", and "the attachment picker … shows
 * chips for attached files".
 *
 * The actions are mocked here on purpose: what a click *does* is checked against real
 * request shapes in `working-page-actions.test.ts`, and what remains for this file is
 * whether the drawn control is wired to it at all — the failure where a chip renders
 * perfectly and calls nothing. Nothing asserts geometry: `css: false` in
 * vitest.config.ts makes every `getComputedStyle` empty, so a measured assertion would
 * pass against any stylesheet.
 */

const actions = {
  attachFiles: vi.fn(),
  chooseWorkspace: vi.fn(),
  removeAttachment: vi.fn(),
  setApprovals: vi.fn(),
  submitWorkingPage: vi.fn(),
};

vi.mock("@/screens/working-page-actions", () => actions);

const saveWorkingDraft = vi.fn(async () => null);
vi.mock("@/features/chat/working-session-draft", () => ({
  saveWorkingDraft,
  setWorkingPrompt: (prompt: string) => {
    patchWorkingPage({ prompt, error: null });
    void saveWorkingDraft();
  },
}));

const { WorkingPage } = await import("@/screens/WorkingPage");
const { patchWorkingPage, resetWorkingPage } = await import("@/screens/working-page-store");
const { saveLocalModels } = await import("@/lib/local-models");

const MODEL = {
  provider: "llamacpp",
  model: "qwen3-coder-30b",
  label: "qwen3-coder-30b",
  baseUrl: null,
};

/** A page whose send button is live, so a case can break one thing at a time. */
function armed(): void {
  act(() => {
    patchWorkingPage({
      prompt: "fix the tail",
      workspaceRoot: "/home/dev/archivezip",
      model: MODEL,
      models: [MODEL],
      llamaStatus: readyStatus(),
    });
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  actions.submitWorkingPage.mockResolvedValue("run-9");
});

afterEach(() => {
  act(resetWorkingPage);
  saveLocalModels([]);
});

const box = (): HTMLTextAreaElement =>
  screen.getByRole("textbox", { name: "Describe what you want to build" });

describe("WorkingPage", () => {
  it("can send to a cloud provider with an unrelated local GGUF configured but unloaded", () => {
    saveLocalModels([{ id: "unloaded", name: "Unloaded local", path: "/models/unloaded.gguf" }]);
    armed();
    patchWorkingPage({
      model: { provider: "openai", model: "gpt-4o", label: "gpt-4o", baseUrl: null },
      llamaStatus: null,
    });
    render(<WorkingPage />);
    expect(screen.getByRole("button", { name: "Send" })).toBeEnabled();
  });
  it("draws the export's chips, and the copy the export drew rather than the brief's", () => {
    render(<WorkingPage />);

    expect(screen.getByText("New session in")).toBeInTheDocument();
    expect(screen.getByText("with")).toBeInTheDocument();
    // No workspace read yet: it says so instead of naming the design's example folder.
    expect(screen.getByRole("button", { name: /Open a folder/ })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Select a model/ })).toBeInTheDocument();

    // The export's labels, each of which the prose spec words differently.
    expect(screen.getByRole("button", { name: /^Agent$/ })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Default approvals/ })).toBeInTheDocument();
    expect(screen.getByText("Enter to send")).toBeInTheDocument();
    expect(screen.getByPlaceholderText("Describe what you want to build")).toBeInTheDocument();

    // Drawn checked, as the export draws it.
    expect(screen.getByRole("checkbox", { name: "New worktree" })).toBeChecked();

    expect(screen.getByText("Try")).toBeInTheDocument();
    for (const label of ["Explain this repo", "Fix the failing tests", "Upgrade dependencies"]) {
      expect(screen.getByRole("button", { name: label })).toBeInTheDocument();
    }
  });

  it("draws no Interactive chip, because no run request carries interactivity", () => {
    render(<WorkingPage />);
    /* It was drawn inert with a title saying why. A disabled chip beside the working Approvals chip is
       the same shape, size and colour, so it read as a control whose click does nothing — and the
       absence of a setting does not need a control. */
    expect(screen.queryByRole("button", { name: /Interactive/ })).not.toBeInTheDocument();
  });

  it("keeps the send button shut until the gate opens, and says why", () => {
    render(<WorkingPage />);
    const send = screen.getByRole("button", { name: "Send" });

    expect(send).toBeDisabled();
    expect(send).toHaveAttribute("title", "Type a message before sending.");

    // A draft alone is not enough — there is still no model.
    act(() => {
      patchWorkingPage({ prompt: "go" });
    });
    expect(send).toBeDisabled();
    expect(send).toHaveAttribute("title", "Select a model to run.");

    armed();
    expect(send).toBeEnabled();
    expect(send).toHaveAttribute("title", "Enter to send");
  });

  it("sends on the chord Settings → Chat names, and never on Shift+Enter", () => {
    /* This composer used to send on Enter *and* on ⌘/Ctrl+Enter. 05-settings-pages.md §5.3 made the two
       alternatives — "Send message with (Enter | ⌘+Enter)", where the other chord inserts a newline — and
       this screen was still reading a hardcoded Enter, so the setting worked in Agent Chat and not on the
       screen that starts the run. Both now go through `sendsOnKey`. */
    render(<WorkingPage />);
    armed();

    fireEvent.keyDown(box(), { key: "Enter", shiftKey: true });
    expect(actions.submitWorkingPage).not.toHaveBeenCalled();

    fireEvent.keyDown(box(), { key: "Enter" });
    expect(actions.submitWorkingPage).toHaveBeenCalledTimes(1);

    // The default is Enter, so a modified Enter is a newline rather than a second way to send.
    fireEvent.keyDown(box(), { key: "Enter", metaKey: true });
    expect(actions.submitWorkingPage).toHaveBeenCalledTimes(1);
  });

  it("swaps the sending chord with the setting", async () => {
    const { setSetting, resetSetting, SEND_WITH_KEY } = await import("@/lib/settings");
    setSetting("user", SEND_WITH_KEY, "mod-enter");
    render(<WorkingPage />);
    armed();

    fireEvent.keyDown(box(), { key: "Enter" });
    expect(actions.submitWorkingPage).not.toHaveBeenCalled();

    fireEvent.keyDown(box(), { key: "Enter", ctrlKey: true });
    expect(actions.submitWorkingPage).toHaveBeenCalledTimes(1);
    resetSetting("user", SEND_WITH_KEY);
  });

  it("does not send on Enter while the gate is shut", () => {
    render(<WorkingPage />);
    fireEvent.keyDown(box(), { key: "Enter" });
    expect(actions.submitWorkingPage).not.toHaveBeenCalled();
  });

  it("hands the accepted run to its caller, since §2.3 is where it goes", async () => {
    const onRunStarted = vi.fn();
    render(<WorkingPage onRunStarted={onRunStarted} />);
    armed();

    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    await act(async () => {
      await Promise.resolve();
    });
    expect(onRunStarted).toHaveBeenCalledWith("run-9", "fix the tail");
  });

  it("keeps the draft across an unmount, which is what a screen switch is", () => {
    const first = render(<WorkingPage />);
    fireEvent.change(box(), { target: { value: "half-written thought" } });
    first.unmount();

    render(<WorkingPage />);
    expect(box()).toHaveValue("half-written thought");
    expect(saveWorkingDraft).toHaveBeenCalledOnce();
  });

  it("shows a durable draft failure and wires its retry control", () => {
    patchWorkingPage({ draftSaveError: "Draft could not be saved. Disk full." });
    render(<WorkingPage />);
    expect(screen.getByRole("alert")).toHaveTextContent("Disk full");
    fireEvent.click(screen.getByRole("button", { name: "Retry draft save" }));
    expect(saveWorkingDraft).toHaveBeenCalledOnce();
  });

  it("fills the composer from a quick start", () => {
    render(<WorkingPage />);
    fireEvent.click(screen.getByRole("button", { name: "Fix the failing tests" }));
    expect(box()).toHaveValue("Fix the failing tests");
  });

  it("shows a chip per attached file, and detaches on its ✕", () => {
    render(<WorkingPage />);
    act(() => {
      patchWorkingPage({
        attachments: [
          { token: "app.py", path: "/w/src/app.py", name: "app.py" },
          { token: "app.py-2", path: "/w/tests/app.py", name: "app.py" },
        ],
      });
    });

    expect(screen.getAllByText("app.py")).toHaveLength(2);
    // Titled by full path: two chips reading "app.py" are otherwise indistinguishable.
    expect(screen.getAllByTitle("/w/tests/app.py")).toHaveLength(1);

    fireEvent.click(screen.getAllByRole("button", { name: "Remove app.py" })[1] as HTMLElement);
    expect(actions.removeAttachment).toHaveBeenCalledWith("app.py-2");
  });

  it("routes the attach button and the workspace chip at the Tauri pickers", () => {
    render(<WorkingPage />);
    fireEvent.click(screen.getByRole("button", { name: "Attach files" }));
    expect(actions.attachFiles).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole("button", { name: /Open a folder/ }));
    expect(actions.chooseWorkspace).toHaveBeenCalledTimes(1);
  });

  it("draws no effort chip for a model that has no effort parameter", () => {
    render(<WorkingPage />);
    armed();

    /* This asserted the opposite until a screenshot showed why it was wrong: the chip rendered disabled,
     * reading "Auto", the same shape and colour as the live "Agent" chip beside it — so it read as a
     * button that did nothing when clicked. A local GGUF never takes an effort setting, so on this
     * machine that dead chip was permanent. The absence of a preference is not a control (R17.4). */
    expect(screen.queryByRole("button", { name: /^Auto$/ })).toBeNull();
    // The mode chip beside it is untouched, so the row did not lose a working control with it.
    expect(screen.getByRole("button", { name: /^Agent$/ })).toBeInTheDocument();
  });

  it("opens the mode menu from its chip, and announces itself as one", () => {
    render(<WorkingPage />);
    const chip = screen.getByRole("button", { name: /^Agent$/ });

    // Radix's own trigger props, which reach the button only because `Chiplet` forwards
    // its ref and spreads the rest — a dropped ref also drops Escape's focus return.
    expect(chip).toHaveAttribute("aria-haspopup", "dialog");
    expect(chip).toHaveAttribute("aria-expanded", "false");

    fireEvent.click(chip);
    expect(chip).toHaveAttribute("aria-expanded", "true");
    const menu = screen.getByRole("dialog", { name: "Mode" });
    for (const label of ["Ask", "Plan", "Agent"]) {
      expect(within(menu).getByRole("button", { name: label })).toBeInTheDocument();
    }

    fireEvent.click(within(menu).getByRole("button", { name: "Ask" }));
    expect(menu).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: /^Ask$/ })).toBeInTheDocument();
  });

  it("draws the branch the shell read, not a fixture of its own", () => {
    render(<WorkingPage />);
    // `shell/runtime.ts` seeds `editor.branch` and `git_status` replaces it; either
    // way this chip and the status bar's cannot disagree, because it is one store.
    const chip = screen.getByTitle("Current branch");
    expect(chip).toHaveTextContent(/\S/);
    // Inert: there is no "switch branch" command on this screen, and a chip that
    // looks clickable and is not would be worse than one that admits it.
    expect(chip).toBeDisabled();
  });
});
