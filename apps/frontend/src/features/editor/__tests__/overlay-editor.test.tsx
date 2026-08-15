/**
 * The Overlay_Editor — ui-rebuild UR5.1, UR5.2 (task 7.1), UR5.4 (task 7.3).
 *
 * `MonacoView` is mocked to a stub that records the `file` prop it was handed. The point of the
 * mock is not speed: the identity of that object is the assertion. UR5.2's "two sources of truth for
 * one dirty buffer" is prevented by the peek editing the same `openFiles` entry a tab would, and the
 * only way to see that from the host is to look at what it passes down.
 *
 * That the editor mounted is the *existing* one — no second Monaco stack anywhere in the tree — is
 * `src/__tests__/monaco-single-stack.test.ts`, which a mock here cannot speak to.
 *
 * The toast is mocked because UR5.4 is a claim about what the user is *told*, and sonner renders
 * into a `<Toaster>` no test here mounts — asserting on the DOM would assert the absence of a
 * provider rather than the presence of a notice.
 */
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { OverlayEditor } from "@/features/editor/OverlayEditor";
import { toast } from "@/components/ui/toast";
import { useApp, type OpenFile } from "@/lib/store";

const mounted = vi.hoisted(() => ({ files: [] as OpenFile[] }));

vi.mock("@/components/ui/toast", () => ({
  toast: { warning: vi.fn(), success: vi.fn(), error: vi.fn(), info: vi.fn() },
}));

vi.mock("@/features/editor/MonacoView", async () => {
  const React = await import("react");
  return {
    MonacoView: ({ file }: { file: OpenFile }) => {
      mounted.files.push(file);
      return React.createElement("div", { "data-testid": "editor", "data-path": file.path });
    },
  };
});

/** In `MOCK_FILE_CONTENT` and *not* in the seeded `openFiles`, so the load path runs. */
const PEEKED = "/src/components/Button.tsx";

const query = (selector: string) => document.querySelector<HTMLElement>(selector);
const overlay = () => query("[data-zoc-overlay-editor]");

beforeEach(() => {
  mounted.files = [];
  vi.mocked(toast.warning).mockClear();
  useApp.setState((s) => ({
    mainView: "chat",
    activeFile: "/src/App.tsx",
    peekPath: null,
    // The store is a module singleton across a file's tests. A `PEEKED` entry left behind — dirty,
    // from the edit test — would make the next test's "clean when freshly peeked" assertion true or
    // false on the previous test's evidence, and would skip the load path this suite is here to run.
    openFiles: s.openFiles.filter((f) => f.path !== PEEKED),
  }));
});

afterEach(() => {
  cleanup();
  useApp.setState({ peekPath: null });
});

describe("Feature: zoc-ui-rebuild, task 7.1: the peek (UR5.1)", () => {
  it("renders nothing at all until something is peeked", () => {
    render(<OverlayEditor />);
    expect(overlay()).toBeNull();
    // Not merely hidden: an always-mounted dialog would mount the editor on every launch, which is
    // the bundle cost this phase is measured on.
    expect(mounted.files).toHaveLength(0);
  });

  it("floats the file over the view the user was in, without moving them to the editor", async () => {
    render(<OverlayEditor />);
    await act(async () => {
      await useApp.getState().peekFile(PEEKED);
    });

    expect(overlay()?.getAttribute("data-zoc-overlay-editor")).toBe(PEEKED);
    expect(query("[data-zoc-overlay-dir]")?.textContent).toBe("/src/components/");
    // The whole of "without rearranging my layout": the view behind the peek is still the one the
    // user chose, and the editor's own active tab has not been switched underneath them.
    expect(useApp.getState().mainView).toBe("chat");
    expect(useApp.getState().activeFile).toBe("/src/App.tsx");
  });

  it("hands the editor the same buffer a tab would get (UR5.2)", async () => {
    render(<OverlayEditor />);
    await act(async () => {
      await useApp.getState().peekFile(PEEKED);
    });

    const entry = useApp.getState().openFiles.find((f) => f.path === PEEKED);
    expect(entry).toBeDefined();
    // Identity, not equality. A peek holding its own copy could be saved from either side with
    // different contents, and a deep-equal assertion would not tell those two apart.
    expect(mounted.files.at(-1)).toBe(entry);
  });

  it("peeks a file that is already open without loading it twice", async () => {
    render(<OverlayEditor />);
    const before = useApp.getState().openFiles.length;
    await act(async () => {
      await useApp.getState().peekFile("/src/App.tsx");
    });

    expect(useApp.getState().openFiles).toHaveLength(before);
    expect(overlay()).not.toBeNull();
  });

  it("promotes the peek to a tab on expand, and stops covering it", async () => {
    render(<OverlayEditor />);
    await act(async () => {
      await useApp.getState().peekFile(PEEKED);
    });

    await act(async () => {
      query("[data-zoc-overlay-expand]")?.click();
    });

    expect(useApp.getState().activeFile).toBe(PEEKED);
    expect(useApp.getState().mainView).toBe("editor");
    // An overlay left open over the file it just switched to would be the one arrangement worse
    // than not expanding at all.
    expect(overlay()).toBeNull();
  });

  it("keeps the buffer on close, so nothing typed into a peek is lost (UR5.4)", async () => {
    render(<OverlayEditor />);
    await act(async () => {
      await useApp.getState().peekFile(PEEKED);
    });
    act(() => {
      useApp.getState().updateFile(PEEKED, "edited in the peek\n");
    });

    await act(async () => {
      query("[data-zoc-overlay-close]")?.click();
    });

    expect(overlay()).toBeNull();
    const kept = useApp.getState().openFiles.find((f) => f.path === PEEKED);
    expect(kept?.content).toBe("edited in the peek\n");
    expect(kept?.dirty).toBe(true);
  });

  it("shows the unsaved marker while the peek holds an edit", async () => {
    render(<OverlayEditor />);
    await act(async () => {
      await useApp.getState().peekFile(PEEKED);
    });
    expect(query("[data-zoc-overlay-dirty]")).toBeNull();

    act(() => {
      useApp.getState().updateFile(PEEKED, "edited\n");
    });
    expect(query("[data-zoc-overlay-dirty]")).not.toBeNull();
  });
});

describe("Feature: zoc-ui-rebuild, task 7.3: dismissing a peek that holds edits (UR5.4)", () => {
  /** A peeked file with an unsaved edit in it — the only state UR5.4 is about. */
  async function peekAndEdit() {
    render(<OverlayEditor />);
    await act(async () => {
      await useApp.getState().peekFile(PEEKED);
    });
    act(() => {
      useApp.getState().updateFile(PEEKED, "edited in the peek\n");
    });
  }

  it("says where the edits went, and offers to go there", async () => {
    await peekAndEdit();
    await act(async () => {
      query("[data-zoc-overlay-close]")?.click();
    });

    expect(toast.warning).toHaveBeenCalledTimes(1);
    const [title, options] = vi.mocked(toast.warning).mock.calls[0] ?? [];
    expect(title).toBe("Unsaved changes kept");
    // The file *name*, because "your edits are somewhere" is what the silence this replaces already
    // conveyed.
    expect(String(options?.description)).toContain("Button.tsx");

    // And the offer works: a notice pointing at a surface the user cannot reach from it is only
    // half a fix.
    const action = options?.action as { label: string; onClick: () => void } | undefined;
    expect(action?.label).toBe("Open");
    await act(async () => {
      action?.onClick();
    });
    expect(useApp.getState().activeFile).toBe(PEEKED);
    expect(useApp.getState().mainView).toBe("editor");
  });

  it("says the same on Escape, which is the dismissal a keyboard user takes", async () => {
    await peekAndEdit();
    await act(async () => {
      fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape", code: "Escape" });
    });

    expect(overlay()).toBeNull();
    expect(toast.warning).toHaveBeenCalledTimes(1);
  });

  it("stays quiet when the peek holds no edits", async () => {
    render(<OverlayEditor />);
    await act(async () => {
      await useApp.getState().peekFile(PEEKED);
    });
    await act(async () => {
      query("[data-zoc-overlay-close]")?.click();
    });

    // A notice on every close would be furniture, and the next real one would go unread.
    expect(toast.warning).not.toHaveBeenCalled();
  });

  it("stays quiet on expand, which is not hiding anything", async () => {
    await peekAndEdit();
    await act(async () => {
      query("[data-zoc-overlay-expand]")?.click();
    });

    // Expand puts the user *on* the file. Telling them their edits are in the editor they are now
    // looking at is noise.
    expect(useApp.getState().activeFile).toBe(PEEKED);
    expect(toast.warning).not.toHaveBeenCalled();
  });
});
