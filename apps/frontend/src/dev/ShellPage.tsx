import { useEffect } from "react";

import { CONNECTIONS, EDITOR_STATUS, STATS } from "@/fixtures/runtime";
import { AppShell } from "@/shell/AppShell";
import { publishRuntime, stopRuntimeFeed } from "@/shell/runtime";

/* #/dev/shell — 01-shell.md §1.1's first acceptance line: "renders the shell with a
 * placeholder center column". Exists so the chrome's reflow, the two popovers and
 * the persisted toggles are all clickable before any of 02's seven screens do.
 *
 * The placeholder states the centre column's real size, because that number is the
 * one thing this route is here to prove: it should read 1018 × 934 with both panels
 * open and the terminal closed, and 1348 × 934 with the right panel shut.
 */
export function ShellPage() {
  /* The bar reads the real hardware probe now, and this route is usually opened in a
   * browser with no gateway behind it — where three failed samples correctly blank
   * every meter, leaving the resource panel as three "no reading" blocks and the
   * VRAM legend undrawn. That is the truth in the app and useless in a design
   * reference, so this route pins the fixtures instead.
   *
   * Ordering is load-bearing and cheap to break: React runs a child's effects before
   * its parent's, so `AppShell` has already started the feed by the time this runs.
   * Stopping it after the fact is what makes the publish below stick — without the
   * stop, the next tick republishes `latest` a second later. */
  useEffect(() => {
    stopRuntimeFeed();
    publishRuntime({ stats: STATS, connections: CONNECTIONS, editor: EDITOR_STATUS });
  }, []);

  return (
    <AppShell>
      <div className="flex h-full w-full flex-col items-center justify-center gap-2">
        <span className="font-ui text-[12.5px] text-text-2">Center column</span>
        <span className="font-mono text-[11px] text-text-3">02-main-screens.md mounts here</span>
      </div>
    </AppShell>
  );
}
