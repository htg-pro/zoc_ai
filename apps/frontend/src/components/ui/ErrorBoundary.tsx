/**
 * The last resort — one error boundary around the centre column.
 *
 * 06-polish.md §6.1's rule is "never a bare centered spinner on a blank page", and a render that throws
 * produces something worse: React unmounts the whole tree and the window goes empty, with the reason only
 * in the console. That is not a hypothetical — the browser pass hit it when a lazy screen suspended
 * during a synchronous update, and the app went blank with no way back.
 *
 * So this catches, keeps the shell, and offers the same two things every other error state in the app
 * offers: the cause in a sentence, the underlying message in mono, and a retry that re-renders the region
 * rather than reloading the window. `ErrorState` draws it, because a crash should look like the app's own
 * error surface rather than a second one nobody designed.
 *
 * A class component on purpose: `componentDidCatch` has no hook equivalent, and this is the one place in
 * the app that needs it.
 */

import { Component, type ErrorInfo, type ReactNode } from "react";

import { ErrorState } from "./ErrorState";

export interface ErrorBoundaryProps {
  children: ReactNode;
  /** Named in the sentence, so "Activity could not render" beats "something went wrong". */
  label: string;
  /** Bumped by the caller to force a remount — a screen switch should clear a previous screen's crash. */
  resetKey?: string;
}

interface ErrorBoundaryState {
  error: Error | null;
}

export class ErrorBoundary extends Component<ErrorBoundaryProps, ErrorBoundaryState> {
  state: ErrorBoundaryState = { error: null };

  static getDerivedStateFromError(error: Error): ErrorBoundaryState {
    return { error };
  }

  componentDidUpdate(previous: ErrorBoundaryProps): void {
    // A crash belongs to the thing that crashed. Navigating away clears it, so one broken screen does not
    // poison the next.
    if (this.state.error !== null && previous.resetKey !== this.props.resetKey) {
      this.setState({ error: null });
    }
  }

  componentDidCatch(error: Error, info: ErrorInfo): void {
    // The console is where a developer looks, and this is the only copy of the component stack.
    console.error(`${this.props.label} crashed`, error, info.componentStack);
  }

  render(): ReactNode {
    const { error } = this.state;
    if (error === null) return this.props.children;
    return (
      <ErrorState
        cause={`${this.props.label} could not be rendered.`}
        detail={error.message}
        onRetry={() => {
          this.setState({ error: null });
        }}
      />
    );
  }
}
