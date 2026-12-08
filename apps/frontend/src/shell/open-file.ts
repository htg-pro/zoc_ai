/**
 * "Open this file in the viewer", as a channel rather than a prop.
 *
 * `AppShell` owns the read-only `CodePopup` because the right panel's tree is what usually opens it. The
 * command palette (06-polish.md §6.2's Files group) needs the same action from outside that subtree, and
 * threading a callback from `App` → `AppShell` → popup would put a shell concern in the palette's props
 * and in `App`'s.
 *
 * So this is a one-value module store, the same shape `screens/nav.ts` uses for the active screen: any
 * surface can ask, and `AppShell` is the single subscriber that answers by opening the popup. A request is
 * a *path*, not a tree row — the palette has a path from `fs_search` and no tree row, and the shell
 * already knows how to turn one into the other.
 */

import { create } from "zustand";
import type { DocumentLocation } from "@/features/editor/document-buffers/store";

interface OpenFileState {
  /** Absolute or workspace-relative path, plus a nonce so asking twice for the same file re-opens it. */
  request: { path: string; nonce: number; location?: DocumentLocation } | null;
  /**
   * The path the viewer currently has open, or `null`.
   *
   * A second value on the same store rather than a second store: the shell answers the request and is
   * therefore the only thing that knows the answer, and the composer's `@`-mention popover needs it to
   * offer the symbols of the file the user is looking at.
   */
  current: string | null;
}

const useOpenFileStore = create<OpenFileState>(() => ({ request: null, current: null }));

export function useOpenFileRequest(): OpenFileState["request"] {
  return useOpenFileStore((state) => state.request);
}

export function useCurrentFile(): string | null {
  return useOpenFileStore((state) => state.current);
}

export function readCurrentFile(): string | null {
  return useOpenFileStore.getState().current;
}

/** The viewer opened (or closed) a file. */
export function setCurrentFile(path: string | null): void {
  useOpenFileStore.setState({ current: path });
}

let requestNonce = 0;
export function requestOpenFile(path: string, location?: DocumentLocation): void {
  requestNonce += 1;
  useOpenFileStore.setState((state) => ({
    ...state,
    request: { path, nonce: requestNonce, location },
  }));
}

/** Called by the shell once it has opened (or refused) the request, so a stale path cannot re-fire. */
export function clearOpenFileRequest(): void {
  useOpenFileStore.setState({ request: null });
}
