/** Feature: zoc-agent-chat-rebuild, R15.2, R16.4. */
import { useSyncExternalStore } from "react";

export interface ConversationSaveFailure {
  key: string;
  message: string;
  retry(): Promise<void>;
}

const failures = new Map<string, readonly ConversationSaveFailure[]>();
const listeners = new Set<() => void>();
const EMPTY: readonly ConversationSaveFailure[] = [];

function publish(sessionId: string, value: readonly ConversationSaveFailure[]): void {
  if (value.length) failures.set(sessionId, value);
  else failures.delete(sessionId);
  listeners.forEach((listener) => listener());
}

/** Keep the failed write and its retry owned by the conversation after navigation. */
export function reportConversationSaveFailure(sessionId: string, failure: ConversationSaveFailure): void {
  publish(sessionId, [...(failures.get(sessionId) ?? EMPTY).filter((item) => item.key !== failure.key), failure]);
}

export function clearConversationSaveFailure(sessionId: string, key: string): void {
  const current = failures.get(sessionId);
  if (current?.some((item) => item.key === key)) publish(sessionId, current.filter((item) => item.key !== key));
}

export function conversationSaveFailures(sessionId: string | null): readonly ConversationSaveFailure[] {
  return sessionId ? failures.get(sessionId) ?? EMPTY : EMPTY;
}

export function useConversationSaveFailures(sessionId: string | null): readonly ConversationSaveFailure[] {
  return useSyncExternalStore(
    (listener) => { listeners.add(listener); return () => { listeners.delete(listener); }; },
    () => conversationSaveFailures(sessionId),
    () => EMPTY,
  );
}

export async function retryConversationSaves(sessionId: string): Promise<void> {
  for (const failure of conversationSaveFailures(sessionId)) await failure.retry();
}
