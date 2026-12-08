/* Transient notices — the sink the app reports outcomes to.
 *
 * Replaces `sonner`, which the rebuild drops: nothing in `new_disgn/` shows a
 * toast. 06-polish.md §6.1 puts failure inline instead — `<ErrorState>` in the
 * region that failed, or a result line under the settings row that caused it —
 * so a floating stack of cards would be a surface the design does not have.
 *
 * What it is NOT allowed to be is nothing. The ~40 callers in `lib/store.ts` are
 * real outcomes ("Couldn't save file", "Reverted"), and a no-op sink would drop
 * them silently while every test stayed green. So notices queue here and a
 * surface subscribes; whatever renders them is the surface's decision, not this
 * module's.
 *
 * The `notify.error(title, { description })` shape is deliberately sonner's:
 * repointing the callers was one import line each, not forty edits.
 */
export type NoticeLevel = "success" | "error" | "warning" | "info" | "message";

export interface Notice {
  id: number;
  level: NoticeLevel;
  title: string;
  description?: string;
  /** ms since epoch, so a surface can age a notice out without its own clock. */
  at: number;
}

type Listener = (notices: readonly Notice[]) => void;

/** Older notices are dropped rather than retained: this is a report, not a log. */
const MAX_NOTICES = 8;

let notices: Notice[] = [];
let nextId = 1;
const listeners = new Set<Listener>();

function push(level: NoticeLevel, title: string, options?: { description?: string }): void {
  const notice: Notice = {
    id: nextId++,
    level,
    title,
    description: options?.description,
    at: Date.now(),
  };
  notices = [...notices, notice].slice(-MAX_NOTICES);
  for (const listener of listeners) listener(notices);
}

export const notify = {
  success: (title: string, options?: { description?: string }) => push("success", title, options),
  error: (title: string, options?: { description?: string }) => push("error", title, options),
  warning: (title: string, options?: { description?: string }) => push("warning", title, options),
  info: (title: string, options?: { description?: string }) => push("info", title, options),
  message: (title: string, options?: { description?: string }) => push("message", title, options),
};

/** Current notices, newest last. */
export function currentNotices(): readonly Notice[] {
  return notices;
}

export function subscribeToNotices(listener: Listener): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function dismissNotice(id: number): void {
  notices = notices.filter((notice) => notice.id !== id);
  for (const listener of listeners) listener(notices);
}

/** Test seam. */
export function clearNotices(): void {
  notices = [];
  for (const listener of listeners) listener(notices);
}
