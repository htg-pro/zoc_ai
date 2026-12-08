/**
 * The viewer's URL for a read-only share — P4 item 24.
 *
 * Two lines, in their own module rather than in `RemotePage.tsx`, because a component file that also
 * exports a function loses fast refresh for the whole file (`react-refresh/only-export-components`) —
 * and because the token belongs to the link, not to the page that draws it.
 *
 * Feature: zoc-agent-chat-rebuild, P4 item 24 (R14.10).
 */

import type { ShareInfo } from "@/lib/tauri-bridge";

/**
 * `http://<lan>:<port>?token=…&runId=…` — what a viewer opens.
 *
 * The token is in the link and not optional: `share.rs` serves the static bundle publicly and gates
 * every byte of live data on it, so a link without the token loads an app that shows nothing. That looks
 * like a broken share rather than an unauthenticated one, which is why nothing builds this URL by hand.
 */
export function viewerUrl(share: ShareInfo): string {
  return `${share.url}?token=${share.token}&runId=${share.run_id}`;
}
