import { useEffect } from "react";

import { clearOverview, invalidateOverview, loadOverview } from "@/screens/overview-loader";

/** Startup waits for workspace hydration and service readiness; later reads follow root changes. */
export function useOverviewWorkspace(workspaceRoot: string | null, ready: boolean): void {
  useEffect(() => {
    if (!ready) return;
    clearOverview();
    void loadOverview();
    return invalidateOverview;
  }, [workspaceRoot, ready]);
}
