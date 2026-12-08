/**
 * The screens that are not in the initial chunk, and the preload that makes switching to them safe.
 *
 * 06-polish.md §6.4 asks for Activity to be lazy. Doing that with `React.lazy` alone crashes the app, and
 * the reason is worth writing down because it will apply to the next lazy screen too:
 *
 *   `screens/nav.ts` is a zustand store read through `useSyncExternalStore`, and React 18 cannot mark an
 *   external-store update as a transition — those updates are always synchronous. A synchronous update
 *   that suspends while the boundary already has mounted content (the screen you were on) makes React
 *   throw "A component suspended while responding to synchronous input", and because that is a suspense
 *   violation rather than a render error, **no error boundary can catch it**: the whole tree unmounts and
 *   the window goes blank. `startTransition` does not help; it has no effect on an external store.
 *
 * So the module is resolved *before* the store moves. {@link preloadScreen} returns the same promise every
 * time, `goToScreen` awaits it, and by the time `screen` changes `React.lazy` has its module and renders
 * without suspending. The chunk stays split, the switch costs one already-resolved microtask after the
 * first visit, and nothing can blank the window.
 */

import { lazy } from "react";

/**
 * One promise per module, shared by `lazy` and the preloader.
 *
 * The whole mechanism depends on there being exactly one: `preloadScreen` and `React.lazy` must resolve
 * the *same* import, or the preload would warm a promise the renderer never waits on and the suspense
 * violation above would come straight back.
 */
function once<T>(load: () => Promise<T>): () => Promise<T> {
  let started: Promise<T> | null = null;
  return () =>
    (started ??= load().catch((error: unknown) => {
      started = null;
      throw error;
    }));
}

/* The four screens outside the initial chunk. Overview and the shell stay eager — §6.4 names them as the
 * first paint, and a lazy Overview would put a fallback where the window's first frame belongs. */
const importActivity = once(() => import("./Activity"));
const importAgentChat = once(() => import("./AgentChat"));
const importReviewDiff = once(() => import("./ReviewDiff"));
const importWorkingPage = once(() => import("./WorkingPage"));

export const LazyActivity = lazy(() => importActivity().then((m) => ({ default: m.Activity })));
export const LazyAgentChat = lazy(() => importAgentChat().then((m) => ({ default: m.AgentChat })));
export const LazyReviewDiff = lazy(() =>
  importReviewDiff().then((m) => ({ default: m.ReviewDiff })),
);
export const LazyWorkingPage = lazy(() =>
  importWorkingPage().then((m) => ({ default: m.WorkingPage })),
);

/** The lazy screens, by the id `screens/nav.ts` switches on. */
const PRELOADERS: Partial<Record<string, () => Promise<unknown>>> = {
  activity: importActivity,
  "agent-chat": importAgentChat,
  review: importReviewDiff,
  "new-session": importWorkingPage,
};

/**
 * Resolve a screen's module, or `null` when it is already in the initial chunk.
 *
 * `null` rather than a resolved promise, so the caller can keep the common case synchronous — a switch
 * between two eager screens must not cost a microtask.
 */
export function preloadScreen(screen: string): Promise<unknown> | null {
  return PRELOADERS[screen]?.() ?? null;
}
