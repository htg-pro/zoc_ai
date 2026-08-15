/**
 * The Assistant at full window width — ui-rebuild UR13.1, UR13.2, UR13.3.
 *
 * Feature: zoc-agent-chat-rebuild, R1.3, R35.2 (task 25.6's host, at the other size).
 *
 * The design canvas (`new_disgn/index.html`, frames `ch-01`…`ch-03`) makes the Assistant a surface
 * rather than a rail: a Session list on the left, one conversation column at a readable measure in
 * the middle, and nothing else competing for the frame. This composes that out of what already
 * exists — {@link ChatPanelHost} unchanged, and the one Session_List R35.2 asked for — so the
 * full-window surface and the right panel are provably the same panel and cannot drift.
 *
 * ## Why the measure is a max-width rather than a layout
 *
 * A transcript that fills 1440 px is unreadable at any type size; the canvas fixes the column at
 * 768 px. Constraining `ChatPanelHost`'s own root is one class and covers the header, the
 * transcript, the dock and the composer at once — every child inherits the measure instead of each
 * one restating it, which is what keeps a future row from being the one that forgets.
 *
 * ## Why the rail reads the store directly
 *
 * `ChatPanel` takes every input as a prop, deliberately (22.8). This is a *view*, and views in this
 * app read `useApp` — `Shell` does. Threading a render-prop through the host so the rail could be
 * injected would buy nothing: there is one caller, and the alternative is the host growing a second
 * shape of the same seven reads.
 *
 * ## What the rail deliberately does not offer
 *
 * The canvas's rail also lists Agents, Knowledge and Tools. Those are not surfaces in this build,
 * and the canvas's own rule — never render a control that would refuse — makes an entry that leads
 * nowhere worse than its absence.
 */
import { Plus } from "lucide-react";

import { SessionList } from "@/features/sessions/SessionList";
import { useApp } from "@/lib/store";
import { useViewport } from "@/lib/use-viewport";
import { ChatPanelHost } from "./ChatPanelHost";
import { rootName } from "./panel-state";

export function AssistantView() {
  const sessions = useApp((state) => state.sessions);
  const activeSessionId = useApp((state) => state.activeSessionId);
  const workspaceRoot = useApp((state) => state.workspaceRoot);
  const selectSession = useApp((state) => state.selectSession);
  const createSession = useApp((state) => state.createSession);
  const renameSession = useApp((state) => state.renameSession);
  const deleteSession = useApp((state) => state.deleteSession);
  const viewport = useViewport();

  // The same rule the two sessions surfaces and the header's "New chat" use: a Session needs a real
  // folder, so with no workspace open the control is absent rather than present and refusing.
  const root = (workspaceRoot ?? "").trim();
  const canCreate = root.length > 0 && root !== "/";

  return (
    <div
      data-zoc-assistant-view=""
      className="flex h-full min-h-0 w-full"
      style={{ backgroundColor: "var(--zoc-bg)" }}
    >
      {viewport.hideSide ? null : (
        <aside
          data-zoc-assistant-rail=""
          aria-label="Sessions"
          className="flex w-[264px] shrink-0 flex-col border-r"
          style={{ borderColor: "var(--zoc-border)", backgroundColor: "var(--zoc-panel)" }}
        >
          <div className="flex items-center justify-between gap-2 px-3 py-2.5">
            <span
              data-zoc-assistant-rail-root=""
              className="truncate"
              style={{
                color: "var(--zoc-text)",
                fontSize: "var(--zoc-text-meta)",
                fontWeight: 500,
              }}
              title={workspaceRoot ?? undefined}
            >
              {rootName(workspaceRoot) ?? "No workspace"}
            </span>
            {canCreate ? (
              <button
                type="button"
                data-zoc-assistant-new-session=""
                onClick={() => {
                  void createSession(`Session ${new Date().toLocaleTimeString()}`, root);
                }}
                className="inline-flex items-center gap-1 rounded-[var(--zoc-radius-chip)] border px-1.5 py-1 hover:bg-[var(--zoc-row-bg)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[color:var(--zoc-agent-strong)]"
                style={{
                  borderColor: "var(--zoc-border)",
                  color: "var(--zoc-text-secondary)",
                  fontSize: "var(--zoc-text-label)",
                }}
              >
                <Plus aria-hidden className="size-3" />
                New chat
              </button>
            ) : null}
          </div>

          <div className="min-h-0 flex-1 border-t" style={{ borderColor: "var(--zoc-border)" }}>
            <SessionList
              className="h-full pt-1"
              sessions={sessions}
              activeSessionId={activeSessionId}
              workspaceRoot={workspaceRoot}
              onSelect={(id) => {
                void selectSession(id);
              }}
              onRename={(id, title) => {
                void renameSession(id, title);
              }}
              onDelete={(id) => {
                void deleteSession(id);
              }}
            />
          </div>
        </aside>
      )}

      <ChatPanelHost className="mx-auto h-full w-full max-w-[var(--zoc-measure)]" />
    </div>
  );
}
