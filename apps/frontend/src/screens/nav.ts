/**
 * Which screen the centre column is showing — 02-main-screens.md, and the reason
 * `App.tsx` stopped hard-mounting Overview.
 *
 * ## Why this is a store and not a route
 *
 * `App.tsx`'s own header already says it: the seven screens of 02-main-screens.md
 * are sidebar selections inside one frameless window, which has no address bar to
 * show a URL in. The hash router that exists is dev-only (`#/dev/*`) and stays
 * that way. So navigation is one module-level value, read by the shell for its
 * breadcrumb and by `App` for its centre column.
 *
 * Module-level rather than React state for the same reason as the composer store:
 * a screen switch must not reset the screen it switched away from.
 */

import { create } from "zustand";

import { basename } from "@/lib/permissions-engine";

import { loadActivity } from "./activity-actions";
import { enterAgentChat, reopenAgentChat, reopenAgentChatSession } from "./agent-chat-actions";
import { readAgentChat } from "./agent-chat-store";
import { preloadScreen } from "./lazy";
import { loadReview, reviewRunId } from "./review-actions";
import { flushWorkingDraft } from "./working-page-actions";
import { readWorkingPage } from "./working-page-store";

/** The screens that exist. The rest of §2.6–§2.7 extend this union as they land. */
export type Screen = "overview" | "new-session" | "agent-chat" | "review" | "activity";

export interface ConversationLocation {
  sessionId: string | null;
  runId: string | null;
  title?: string;
  live?: boolean;
}

interface Destination {
  screen: Screen;
  conversation?: ConversationLocation;
}

interface NavState {
  root: string | null;
  current: Destination;
  back: Destination[];
  forward: Destination[];
  failure: { message: string; retry: () => void } | null;
}

function initialNavigation(root: string | null): NavState {
  return { root, current: { screen: "overview" }, back: [], forward: [], failure: null };
}

export const useNavigation = create<NavState>(() => initialNavigation(null));
let generation = 0;

export function setNavigationWorkspace(root: string | null): void {
  const { root: previous, current } = useNavigation.getState();
  if (previous === root) return;
  generation += 1;
  useNavigation.setState({
    ...initialNavigation(root),
    current: { screen: current.screen === "new-session" ? "new-session" : "overview" },
  });
}

export function useScreen(): Screen {
  return useNavigation((s) => s.current.screen);
}

export function goToScreen(screen: Screen): void {
  const conversation =
    screen === "review"
      ? currentConversation(reviewRunId())
      : screen === "agent-chat"
        ? currentConversation()
        : undefined;
  navigate({ screen, conversation });
}

export function goToConversation(conversation: ConversationLocation, started = false): void {
  navigate({ screen: "agent-chat", conversation }, undefined, started);
}

export function moveNavigation(direction: "back" | "forward"): void {
  setNavigationWorkspace(readWorkingPage().workspaceRoot);
  const target = useNavigation.getState()[direction].at(-1);
  if (target) navigate(target, direction);
}

function currentConversation(runId?: string | null): ConversationLocation {
  const chat = readAgentChat();
  const turn =
    runId === undefined ? chat.turns.at(-1) : chat.turns.find((item) => item.runId === runId);
  return { sessionId: chat.sessionId, runId: runId ?? turn?.runId ?? null, title: turn?.prompt };
}

function remember(destination: Destination): Destination {
  if (destination.screen !== "agent-chat") return destination;
  const chat = currentConversation();
  const previous = destination.conversation;
  return previous && (previous.sessionId !== chat.sessionId || !chat.sessionId)
    ? destination
    : {
        ...destination,
        conversation: {
          ...chat,
          runId: chat.runId ?? previous?.runId ?? null,
          title: chat.title ?? previous?.title,
        },
      };
}

function sameDestination(left: Destination, right: Destination): boolean {
  if (left.screen !== right.screen) return false;
  const sessionId = left.conversation?.sessionId;
  return (
    sessionId === right.conversation?.sessionId &&
    ((!!sessionId && left.screen === "agent-chat") ||
      left.conversation?.runId === right.conversation?.runId)
  );
}

function navigate(target: Destination, direction?: "back" | "forward", started = false): void {
  const root = readWorkingPage().workspaceRoot;
  setNavigationWorkspace(root);
  const state = useNavigation.getState();
  const current = remember(state.current);
  const attempt = ++generation;
  const isCurrent = () => attempt === generation && readWorkingPage().workspaceRoot === root;
  useNavigation.setState({ failure: null });

  const commit = () => {
    if (!isCurrent()) return;
    if (target.screen === "activity") void loadActivity();
    if (target.screen === "review") loadReview(target.conversation?.runId);
    if (direction === "back") {
      useNavigation.setState({
        current: target,
        back: state.back.slice(0, -1),
        forward: [...state.forward, current],
      });
    } else if (direction === "forward") {
      useNavigation.setState({
        current: target,
        back: [...state.back, current],
        forward: state.forward.slice(0, -1),
      });
    } else if (!sameDestination(current, target)) {
      useNavigation.setState({ current: target, back: [...state.back, current], forward: [] });
    } else {
      useNavigation.setState({ current: target });
    }
  };

  const pending = preloadScreen(target.screen);
  if (pending === null) {
    commit();
    return;
  }
  // Preload before committing the external store. React cannot transition this update.
  void pending
    .then(async () => {
      if (!isCurrent()) return;
      const location = target.conversation;
      if (location && (location.runId || location.sessionId)) {
        const chat = readAgentChat();
        const ownsTarget = location.sessionId
          ? chat.sessionId === location.sessionId &&
            (target.screen !== "review" || chat.turns.some((turn) => turn.runId === location.runId))
          : chat.turns.some((turn) => turn.runId === location.runId);
        if (started && location.runId) {
          enterAgentChat(location.runId, location.title ?? "Session");
        } else if (!ownsTarget || chat.restoration) {
          if (current.screen === "new-session") await flushWorkingDraft();
          if (!isCurrent()) return;
          if (location.sessionId) {
            await reopenAgentChatSession(
              location.sessionId,
              location.runId ?? undefined,
              isCurrent,
            );
            const restored = readAgentChat();
            if (restored.restoration || restored.sessionId !== location.sessionId) {
              throw new Error(
                restored.restoration?.message ?? "Could not open the saved conversation.",
              );
            }
          } else if (location.runId) {
            if (location.live && !direction)
              enterAgentChat(location.runId, location.title ?? "Session");
            else await reopenAgentChat(location.runId, location.title ?? "Session");
          }
        }
      }
      commit();
    })
    .catch((error: unknown) => {
      if (!isCurrent()) return;
      useNavigation.setState({
        failure: {
          message:
            error instanceof Error && !/import|module/iu.test(error.message)
              ? error.message
              : "Could not open this view. Try again.",
          retry: () => navigate(target, direction, started),
        },
      });
    });
}

/** Test/dev seam. */
export function resetNav(): void {
  generation += 1;
  useNavigation.setState(initialNavigation(readWorkingPage().workspaceRoot), true);
}

/**
 * Which of `Sidebar`'s three highlight states a screen belongs to.
 *
 * `Sidebar` already models `view: "chats" | "overview" | "settings"` and highlights
 * its footer nav from it, so the mapping is a lookup rather than new state. The
 * Working Page is a session being composed, hence `chats`: the sidebar's session
 * list is the region it belongs to.
 */
export const SIDEBAR_VIEW: Record<Screen, "chats" | "overview" | "settings"> = {
  overview: "overview",
  "new-session": "chats",
  // A live run is the session it belongs to, so the sidebar keeps its list highlighted.
  "agent-chat": "chats",
  // The review gate belongs to the run that is blocked on it, which is a session.
  review: "chats",
  // Activity is a workspace-wide report, not one session's — the same region Overview belongs to,
  // and the screen Overview's "View all" goes to.
  activity: "overview",
};

const SCREEN_CRUMB: Record<Screen, string> = {
  overview: "Overview",
  "new-session": "New session",
  "agent-chat": "Agent chat",
  review: "Review changes",
  activity: "Activity",
};

/**
 * The titlebar's breadcrumb.
 *
 * The second segment is the real workspace's folder name, not the hardcoded
 * "Archivezip" the shell defaulted to — that string was the design's example
 * workspace, and reading it back to a user who opened something else is the same
 * class of lie as a fabricated number. With no workspace bound, the crumb says so
 * rather than naming a folder that is not open.
 */
export function crumbFor(screen: Screen, workspaceRoot: string | null): string {
  const label = workspaceRoot === null ? null : basename(workspaceRoot) || workspaceRoot;
  return label === null ? SCREEN_CRUMB[screen] : `${SCREEN_CRUMB[screen]} · ${label}`;
}
