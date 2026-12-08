/**
 * "Open the command palette", as a channel — 06-polish.md §6.2.
 *
 * ⌘K is the palette's own binding and lives in the component, but two other surfaces need to *open* it: the
 * right panel's Search button (there is no rebuilt Search panel, and the palette is what searches files
 * today) and anything else that later wants a "search everything" affordance.
 *
 * A one-boolean module store rather than a prop, for the same reason `shell/open-file.ts` is one: the palette
 * is mounted by `App` beside the shell, so a callback would have to be threaded through `AppShell` and every
 * panel between them, which puts a keyboard concern in five components' props.
 */

import { create } from "zustand";

interface PaletteState {
  /** Bumped rather than set, so asking twice in a row re-opens after a dismissal. */
  requests: number;
}

const usePaletteStore = create<PaletteState>(() => ({ requests: 0 }));

/** The palette subscribes to this and opens when it changes. */
export function usePaletteRequests(): number {
  return usePaletteStore((state) => state.requests);
}

export function openPalette(): void {
  usePaletteStore.setState((state) => ({ requests: state.requests + 1 }));
}
