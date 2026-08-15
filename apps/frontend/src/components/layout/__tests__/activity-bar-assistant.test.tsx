import { beforeEach, describe, expect, it } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";

import { ActivityBar } from "../ActivityBar";
import { TooltipProvider } from "@/components/ui/tooltip";
import { useApp } from "@/lib/store";

/**
 * The Activity bar's two Assistant rules — ui-rebuild UR13.1.
 *
 * The app boots into the Assistant, which suppresses the side panel and renders its own Session rail.
 * That makes one existing branch wrong from this view: "clicking the active entry collapses the
 * panel" would toggle something invisible and leave the user on the view they were trying to leave.
 * A dead click on the entry you just pressed is the kind of defect a screenshot cannot show and a
 * user reports as "the Explorer button does nothing".
 */
const initial = useApp.getState();

function mount() {
  return render(
    <TooltipProvider>
      <ActivityBar />
    </TooltipProvider>,
  );
}

beforeEach(() => {
  cleanup();
  useApp.setState({ ...initial });
});

describe("ActivityBar and the Assistant view (UR13.1)", () => {
  it("boots with the Assistant entry active", () => {
    // The default view, asserted here rather than only in the store test: the pressed state is what
    // tells the user where they are.
    expect(useApp.getState().mainView).toBe("chat");
    mount();
    expect(screen.getByLabelText("Assistant").getAttribute("aria-pressed")).toBe("true");
  });

  it("leaves the Assistant for the editor when a panel entry is pressed", () => {
    mount();
    // `activity` is already "files" and the side panel is already open, which is exactly the state
    // that used to take the collapse branch and return without changing the view.
    expect(useApp.getState().activity).toBe("files");
    expect(useApp.getState().layout.sidePanelOpen).toBe(true);

    fireEvent.click(screen.getByLabelText("Explorer"));

    expect(useApp.getState().mainView).toBe("editor");
    expect(useApp.getState().layout.sidePanelOpen).toBe(true);
  });

  it("still collapses the panel on a second press once the editor is up", () => {
    // The branch is not removed, only scoped: in the editor it is the behaviour it always was.
    useApp.setState({ mainView: "editor" });
    mount();
    fireEvent.click(screen.getByLabelText("Explorer"));
    expect(useApp.getState().layout.sidePanelOpen).toBe(false);
    expect(useApp.getState().mainView).toBe("editor");
  });

  it("toggles back to the editor from the Assistant entry", () => {
    mount();
    fireEvent.click(screen.getByLabelText("Assistant"));
    expect(useApp.getState().mainView).toBe("editor");
    cleanup();
    mount();
    fireEvent.click(screen.getByLabelText("Assistant"));
    expect(useApp.getState().mainView).toBe("chat");
  });
});
