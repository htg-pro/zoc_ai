import { create } from "zustand";

import type { SettingsPageId } from "@/features/settings/settingsNav";
import { OVERVIEW } from "@/fixtures/overview";

/**
 * The seven settings pages a customization row deep-links to — 05-settings-pages.md
 * §5.15–5.21.
 *
 * The id set itself is `features/settings/settingsNav.ts`'s, re-exported rather than
 * restated: 04-settings-shell.md §"Routing & state" asks for one list that "the
 * router, the rail and the Overview deep links all read", so a second seven-line
 * union here would be exactly the duplicated triplet it forbids. The rows only ever
 * use the seven Customizations ids; the type is the whole rail's.
 *
 * `extensions` is the one slug that is not the design pack's word. Every prompt in the
 * pack says "Plugins" (§5.20's heading, §2.1's list, 04-settings-shell.md's nav), and
 * the export draws "Plugins" 41 times — but the shipped app decided otherwise and
 * `__tests__/vocabulary.test.ts` enforces it: the nav entry, the section heading and
 * the palette command all say Extensions. That rule outranks a label in a mockup here
 * for a reason stronger than consistency — `lib/commands.ts:323` already runs
 * `openSettings("extensions")`, and `openSettings` takes an untyped `string`. A
 * `plugins` slug would have compiled, and the palette and this row would have opened
 * the same page under two different ids with nothing to catch it.
 *
 * 05-settings-pages.md §5.20 inherits the rename when it is built.
 */
export type SettingsPage = SettingsPageId;

export type StatId = "sessions" | "models" | "tokens" | "runs";

/**
 * A stat tile's data. The glyph is *not* here: it belongs to the design, and a real
 * `GET /overview` would send counts, not lucide names. `Overview.tsx` keys its glyph off
 * the id instead, so the fixture stays a plain serialisable record.
 */
export interface StatCard {
  id: StatId;
  label: string;
  value: string;
  /** "+1 today", "38 tok/s avg". Empty string draws no delta line. */
  delta: string;
}

/**
 * The five states a run row can be drawn in. Mirrors the gateway's own `RunState`
 * in `run_history.py` exactly; `cancelled` is a real diary outcome (the R3.10
 * error terminal tagged `cancelled`) and not a synonym for `failed` — a run the
 * user stopped did not go wrong.
 */
export type RunState = "merged" | "review" | "running" | "failed" | "cancelled";

export interface RunSummary {
  id: string;
  title: string;
  model: string;
  /** Pre-formatted: "4m 12s". A duration is stored as ms and drawn a dozen ways. */
  duration: string;
  state: RunState;
}

export interface Customization {
  page: SettingsPage;
  label: string;
  /** "12", or "18 enabled" for Tools — see `fixtures/overview.ts`. */
  count: string;
}

export interface OverviewData {
  stats: StatCard[];
  runs: RunSummary[];
  customizations: Customization[];
}

const useOverviewStore = create<OverviewData>(() => OVERVIEW);

/** §2.1: "Data from `useOverview()` reading the store; fixtures supply the numbers." */
export function useOverview(): OverviewData {
  return useOverviewStore((s) => s);
}

/** The seam a real aggregate query replaces, and what the empty-state test drives. */
export function publishOverview(data: OverviewData): void {
  useOverviewStore.setState(data, true);
}

export function resetOverview(): void {
  publishOverview(OVERVIEW);
}
