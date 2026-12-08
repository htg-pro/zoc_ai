import { cleanup, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const loader = vi.hoisted(() => ({
  clearOverview: vi.fn(),
  invalidateOverview: vi.fn(),
  loadOverview: vi.fn(async () => undefined),
}));
vi.mock("@/screens/overview-loader", () => loader);
const { useOverviewWorkspace } = await import("@/screens/use-overview-workspace");

function Harness({ root, ready }: { root: string | null; ready: boolean }) {
  useOverviewWorkspace(root, ready);
  return null;
}

beforeEach(() => vi.clearAllMocks());
afterEach(cleanup);

describe("Overview workspace lifecycle", () => {
  it("waits for startup readiness, then reads once and again only when the root changes", () => {
    const view = render(<Harness root={null} ready={false} />);
    view.rerender(<Harness root="/old" ready={false} />);
    expect(loader.loadOverview).not.toHaveBeenCalled();
    view.rerender(<Harness root="/old" ready />);
    expect(loader.loadOverview).toHaveBeenCalledTimes(1);
    expect(loader.clearOverview).toHaveBeenCalledTimes(1);
    expect(loader.clearOverview.mock.invocationCallOrder[0]).toBeLessThan(
      loader.loadOverview.mock.invocationCallOrder[0]!,
    );
    view.rerender(<Harness root="/old" ready />);
    expect(loader.loadOverview).toHaveBeenCalledTimes(1);
    view.rerender(<Harness root="/new" ready />);
    expect(loader.invalidateOverview).toHaveBeenCalledTimes(1);
    expect(loader.loadOverview).toHaveBeenCalledTimes(2);
    expect(loader.clearOverview).toHaveBeenCalledTimes(2);
  });

  it("invalidates an active read while onboarding or a dev route suspends the app", () => {
    const view = render(<Harness root="/old" ready />);
    view.rerender(<Harness root="/old" ready={false} />);
    expect(loader.invalidateOverview).toHaveBeenCalledTimes(1);
    expect(loader.loadOverview).toHaveBeenCalledTimes(1);
    view.rerender(<Harness root="/new" ready />);
    expect(loader.loadOverview).toHaveBeenCalledTimes(2);
    view.unmount();
    expect(loader.invalidateOverview).toHaveBeenCalledTimes(2);
  });
});
