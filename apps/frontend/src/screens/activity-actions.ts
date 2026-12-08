/**
 * What Activity actually does — 02-main-screens.md §2.5.
 *
 * One read and one write. The read is `GET /v1/agent/runs`, which the gateway folds out of the
 * Session_Diary; the write is a CSV file, through the desktop bridge rather than a browser download.
 *
 * ## Why the range chip does not re-fetch
 *
 * `GET /v1/agent/runs` takes one parameter, `limit`, and no dates. So the honest shape is a single
 * read of the newest `ACTIVITY_LIMIT` runs and a client-side window over them — changing the range
 * cannot surface a run the fetch did not include, which is exactly why the table head says "N
 * loaded" and not "N total". A re-fetch per range change would cost a full diary re-read on the
 * gateway (`read_diary_entries` walks the whole file) and return the same rows.
 *
 * ## Why the export writes a file instead of downloading one
 *
 * There is no browser here. `fsWriteText` goes to the Tauri `fs_write_text` command (and to the dev
 * server's `/api/fs/write` in the browser harness), which is the same path every other write in this
 * app takes, and `fsReveal` opens the file manager on the result so the user can see what was made.
 * A `<a download>` blob would work in the dev harness and do nothing in the shipped app.
 */

import { fsReveal, fsWriteText } from "@/lib/tauri-bridge";
import { getWorkspaceServicesClient } from "@/lib/workspace-services-client";
import {
  ACTIVITY_LIMIT,
  patchActivity,
  readActivity,
  toCsv,
  visibleRuns,
  type RangeDays,
  type RunFilter,
} from "@/screens/activity-store";
import { readWorkingPage } from "@/screens/working-page-store";

/** The service copy for a dead sidecar, matching every other surface. */
const UNREACHABLE =
  "Can't reach the agent service, so the run history could not be read. Check that the Zoc AI agent is running and try again.";

/** The name the CSV is written under, in the workspace root. */
const CSV_NAME = "zoc-activity.csv";

/**
 * Read the run history and publish it.
 *
 * A failed read leaves `runs` as `null` rather than `[]`, which is the whole point of the two being
 * different: `[]` renders as an empty-state card saying this workspace has no runs yet, and `null`
 * renders as an error card with a retry. Reporting a dead gateway as "no runs" is the one thing this
 * screen must not do.
 */
export async function loadActivity(): Promise<void> {
  patchActivity({ loading: true, error: null });
  try {
    const client = await getWorkspaceServicesClient();
    const runs = await client.agentRuns(ACTIVITY_LIMIT);
    patchActivity({ runs, loading: false, error: null });
  } catch {
    // The cause is not surfaced: every failure on this path is either a dead sidecar or a 422 from a
    // limit this module owns, and neither is something the user can act on beyond retrying.
    patchActivity({ runs: null, loading: false, error: UNREACHABLE });
  }
}

export function setFilter(filter: RunFilter): void {
  patchActivity({ filter });
}

/**
 * 7 → 14 → 30 → 7.
 *
 * A cycle rather than the export's dropdown: the three windows are all the route can honour, and a
 * menu whose every item does the same kind of thing is a click more than a chip that says the next
 * one. The label always names the range in force, so nothing is hidden behind the cycle.
 */
export function cycleRange(): void {
  const order: RangeDays[] = [7, 14, 30];
  const current = order.indexOf(readActivity().range);
  patchActivity({ range: order[(current + 1) % order.length] ?? 14 });
}

/** The WHEN column's sort arrow. Newest-first is the route's own order and the default. */
export function toggleSort(): void {
  patchActivity({ sort: readActivity().sort === "newest" ? "oldest" : "newest" });
}

/**
 * Write the visible rows to `zoc-activity.csv` in the workspace root and reveal it.
 *
 * The workspace root comes from the Working Page's store, which loads it from `desktop_config_get`.
 * With no root configured there is nowhere to write that the user would find again, so this reports
 * that rather than guessing at `~` — an export that lands somewhere the user did not choose is worse
 * than one that says why it did not happen.
 *
 * Returns the path written, or `null` on any failure, so a caller can assert the outcome.
 */
export async function exportCsv(now = Date.now()): Promise<string | null> {
  const rows = visibleRuns(readActivity(), now);
  if (rows.length === 0) {
    patchActivity({ error: "There is nothing in view to export." });
    return null;
  }

  const root = readWorkingPage().workspaceRoot;
  if (root === null) {
    patchActivity({ error: "Open a workspace first — there is nowhere to write the file yet." });
    return null;
  }

  // Joined with a bare slash rather than `joinPath`: the root is absolute and platform-shaped
  // already, and both Windows APIs and the Tauri command accept a forward slash inside one.
  const path = `${root.replace(/[/\\]+$/, "")}/${CSV_NAME}`;
  const written = await fsWriteText(path, toCsv(rows));
  if (!written) {
    patchActivity({ error: `Could not write ${CSV_NAME} to your workspace.` });
    return null;
  }

  patchActivity({ exported: path, error: null });
  // Best-effort: the file exists either way, and a machine with no file manager should not turn a
  // successful export into a failure.
  await fsReveal(path).catch(() => undefined);
  return path;
}
