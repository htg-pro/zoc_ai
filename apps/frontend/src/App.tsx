import { lazy, Suspense, useEffect, useState, useSyncExternalStore } from "react";

import { Button, ErrorBoundary } from "./components/ui";
import { showsOnboarding } from "./features/onboarding/store";
import {
  closeSettings,
  openSettings,
  settingsPageFromRoute,
} from "./features/settings/settingsNav";
import { useShortcuts } from "./keyboard/shortcuts";
import { startAppearance } from "./lib/appearance";
import { resolveAgentPort } from "./lib/agent-port";
import { hydrateSettings, subscribeSettings } from "./lib/settings";
import { interruptRun, sendReply } from "./screens/agent-chat-actions";
import { isLive, readAgentChat, useAgentChat } from "./screens/agent-chat-store";
import { readRuntimeCapabilities } from "./features/capabilities/client";
import { checkSubmission } from "./features/chat/composer/submission-gate";
import { replyBlockedReason } from "./features/chat/reply-readiness";
import { subscribeRuntimeSessionChanges } from "./lib/canonical-run-client";
import { refreshSessionRuntimeStates } from "./shell/sessions-store";
import type { CapabilityHandlerMap, ServiceVerification } from "./features/capabilities";
import { FIXED_BROWSER_WORKSPACE, isTauri } from "./lib/tauri-bridge";
import { currentViewerContext } from "./lib/viewer-context";
import { notify } from "./lib/notify";
import { Overview } from "./screens/Overview";
import { useOverviewWorkspace } from "./screens/use-overview-workspace";
import { LazyActivity, LazyAgentChat, LazyReviewDiff, LazyWorkingPage } from "./screens/lazy";
import {
  crumbFor,
  goToConversation,
  goToScreen,
  moveNavigation,
  setNavigationWorkspace,
  SIDEBAR_VIEW,
  useNavigation,
  type Screen,
} from "./screens/nav";
import {
  chooseWorkspace,
  flushWorkingDraft,
  loadWorkingPage,
  startNewWorkingSession,
  submitWorkingPage,
} from "./screens/working-page-actions";
import { readWorkingPage, runGate, useWorkingPage } from "./screens/working-page-store";
import { AppShell } from "./shell/AppShell";
import { openSidebarSession } from "./shell/session-navigation";
import { useLayout } from "./shell/layout";
import { useHashRoute } from "./dev/use-hash-route";

/* App — the single root. Two things live here and nothing else:
 *
 *   1. the dev routes (#/dev/primitives, #/dev/states, #/dev/shell), which are
 *      hash-only and lazy so they never reach a packaged bundle's initial chunk;
 *   2. the app itself: the shell, with a screen in its centre column — or
 *      03-onboarding.md's flow, on a machine that has not been set up yet.
 *
 * The app's own navigation is store state, not a route — 02-main-screens.md's
 * seven screens are sidebar/rail selections inside one window, and a frameless
 * Tauri window has no address bar to show a URL in. `screens/nav.ts` holds which
 * one is showing; the sidebar's footer and its "New" button are its two writers.
 * Onboarding is the one exception, and §3.0 is explicit about why: "every step is
 * reachable by URL".
 */
const PrimitivesPage = lazy(() =>
  import("./dev/PrimitivesPage").then((m) => ({ default: m.PrimitivesPage })),
);

const StatesPage = lazy(() => import("./dev/StatesPage").then((m) => ({ default: m.StatesPage })));

const ShellPage = lazy(() => import("./dev/ShellPage").then((m) => ({ default: m.ShellPage })));
const OnboardingFlow = lazy(() =>
  import("./features/onboarding/OnboardingFlow").then((m) => ({ default: m.OnboardingFlow })),
);

/* 06-polish.md §6.4, "Startup": "lazy-load the Settings popup, Code/Diff popup and Activity chart; keep
 * the shell and Overview in the initial chunk."
 *
 * The settings popup is 21 pages and the palette pulls `cmdk`; neither is on the path to a first paint,
 * and both are opened by a keystroke that can afford a module fetch. Activity carries the virtualised
 * table. Their `Suspense` fallbacks are `null` on purpose: a popup that has not arrived should show
 * nothing, not a spinner over the screen the user is still looking at. */
const SettingsPopup = lazy(() =>
  import("./features/settings/SettingsPopup").then((m) => ({ default: m.SettingsPopup })),
);

const CommandPalette = lazy(() =>
  import("./keyboard/CommandPalette").then((m) => ({ default: m.CommandPalette })),
);

/* Activity's own `lazy` lives in `screens/lazy.ts`, beside the preloader that resolves it — one promise,
 * so `goToScreen` can await the module the renderer is about to need. */

/** What the error boundary calls the thing that crashed. */
const SCREEN_LABEL: Record<Screen, string> = {
  overview: "Overview",
  "new-session": "New session",
  "agent-chat": "Agent chat",
  review: "Review changes",
  activity: "Activity",
};

const DEV_ROUTES = {
  "/dev/primitives": PrimitivesPage,
  "/dev/states": StatesPage,
  "/dev/shell": ShellPage,
} as const;

export function App() {
  const route = useHashRoute();
  const navigation = useNavigation();
  const screen = navigation.current.screen;
  const workingPage = useWorkingPage();
  const chat = useAgentChat();
  const workspaceRoot = workingPage.workspaceRoot;
  const readOnly = currentViewerContext().readOnly;
  const desktop = isTauri();
  const workspaceBlocked = readOnly
    ? "Shared sessions cannot change the workspace."
    : desktop
      ? null
      : FIXED_BROWSER_WORKSPACE;
  const [runtimeCapabilities, setRuntimeCapabilities] = useState<ServiceVerification>({
    status: "unverified",
    reason: "Agent runtime capabilities have not been checked.",
  });
  useEffect(() => setNavigationWorkspace(workspaceRoot), [workspaceRoot]);
  const DevPage = DEV_ROUTES[route as keyof typeof DEV_ROUTES];
  // The route rather than `DevPage`: the index signature has no `undefined` in it,
  // so a truthiness check on the component reads to the compiler as always-true.
  const isDevRoute = route in DEV_ROUTES;

  /* 03-onboarding.md §3.0/§3.8 — the first-run gate. `showsOnboarding` is the rule; it reads
   * `app.onboarded` and the route, and both are documented at its definition.
   *
   * Read through `subscribeSettings` rather than into local state, so finishing the flow flips this
   * on the same beat `setSetting` lands: the write emits, this re-reads, the shell takes over. */
  const showOnboarding = useSyncExternalStore(subscribeSettings, () => showsOnboarding(route));

  /* The gate has to read disk before it can be trusted, and `hydrateSettings` had no caller.
   *
   * `lib/settings.ts` keeps a synchronous `localStorage` cache in front of the durable file and says
   * disk is what is *true* — so without this, a machine whose web storage was cleared would be told
   * it had never been set up and would be walked through the wizard again. One `invoke`, and the
   * first paint waits for it rather than flashing a wizard over a configured install. */
  const [settingsRead, setSettingsRead] = useState(false);
  const [overviewReady, setOverviewReady] = useState(false);
  useEffect(() => {
    void hydrateSettings().finally(() => setSettingsRead(true));
  }, []);

  /* 05-settings-pages.md §5.2: "Changing accent or density updates the whole app instantly without
   * reload." `startAppearance` writes theme, accent, density, fonts, zoom and the dock height onto the
   * document root and re-applies on every settings write — so this one mount is the consumer for all
   * six Appearance keys, and it runs before onboarding as well as before the shell. */
  useEffect(() => startAppearance(), []);
  useEffect(() => subscribeRuntimeSessionChanges(refreshSessionRuntimeStates), []);

  /* Extensions that carry code actually run now.
   *
   * `lib/plugin-runtime.ts` is the loader — a worker per enabled plugin, commands routed into it, workers
   * stopped when one is disabled — and it had no caller, so an installed extension listed its
   * contributions on the Settings page and executed nothing.
   *
   * Loaded dynamically, and only once something wants a worker: the sandbox pulls the editor bridge and
   * the agent client with it, and a machine with no extensions should not pay for either. `subscribe`
   * rather than a one-shot check, because the first extension is usually installed after startup. */
  useEffect(() => {
    let disposed = false;
    let stopRuntime: (() => void) | null = null;
    let unsubscribe: (() => void) | null = null;
    let starting = false;

    const start = () => {
      if (disposed || stopRuntime !== null || starting) return;
      starting = true;
      void import("./lib/plugin-runtime")
        .then((runtime) => {
          starting = false;
          // Re-checked after the import: the plugin that asked for a worker may have been disabled
          // again while the chunk was in flight.
          if (disposed || runtime.desiredPluginWorkers().size === 0) return;
          stopRuntime = runtime.initPluginRuntime(runtime.createDefaultPluginSandbox());
        })
        .catch(() => {
          starting = false;
        });
    };

    void import("./lib/plugins").then(({ subscribePlugins }) => {
      if (disposed) return;
      start();
      unsubscribe = subscribePlugins(start);
    });

    return () => {
      disposed = true;
      unsubscribe?.();
      stopRuntime?.();
    };
  }, []);

  /* 06-polish.md §6.2: every global shortcut, bound once, from the one registry.
   *
   * The handlers live here because this is the component that already owns navigation and the settings
   * route — and because `keyboard/shortcuts.ts` must stay a data module the palette can search without
   * importing a screen. ⌘, toggles rather than opens: the popup's own listener used to do that, and two
   * listeners for one chord is exactly what §6.2's "no component may attach a raw key listener" is for. */
  const composerBlock =
    !desktop && runtimeCapabilities.status === "unavailable"
      ? "Connect an agent runtime or open Zoc Studio on desktop to send a message."
      : runtimeCapabilities.status === "ready" &&
          runtimeCapabilities.supportedActions.includes("chat.submit")
        ? null
        : "The agent runtime is not ready to send messages yet.";

  function submissionIssue() {
    if (readOnly) return "This shared session is read-only.";
    if (settingsPageFromRoute(window.location.hash.slice(1)))
      return "Close Settings to send a message.";
    const target = useNavigation.getState().current.screen;
    const page = readWorkingPage();
    if (target === "new-session") {
      const gate = runGate(page);
      if (!gate.canStart) return gate.message;
      if (!page.workspaceRoot) return "Open a workspace to save the session.";
    } else if (target !== "agent-chat") {
      return "Open a session to send a message.";
    }
    const current = readAgentChat();
    const input = target === "agent-chat" ? current : page;
    if (target === "agent-chat") {
      if (current.sending) return "Sending the current message…";
      const reason = replyBlockedReason(current, page.llamaStatus, readOnly);
      if (reason) return reason;
    }
    const draft =
      target === "new-session"
        ? page.prompt
        : isLive(current)
          ? current.reply
          : [...current.queued, current.reply].filter(Boolean).join("\n\n");
    const verdict = checkSubmission({
      mode: input.mode,
      workspaceRoot: input.workspaceRoot,
      draft,
    });
    return verdict.permitted ? composerBlock : verdict.message;
  }

  async function submitComposer() {
    if (submissionIssue()) return;
    if (useNavigation.getState().current.screen === "agent-chat") {
      await sendReply();
      return;
    }
    const page = readWorkingPage();
    const runId = await submitWorkingPage();
    const current = readWorkingPage();
    if (
      runId &&
      useNavigation.getState().current.screen === "new-session" &&
      current.workspaceRoot === page.workspaceRoot
    ) {
      goToConversation({ sessionId: current.startedSessionId, runId, title: page.prompt }, true);
    }
  }

  const newSession = () => {
    if (readOnly) return;
    const previous = readWorkingPage();
    const flush =
      useNavigation.getState().current.screen === "new-session"
        ? flushWorkingDraft()
        : Promise.resolve();
    void flush
      .then(() => {
        const current = readWorkingPage();
        if (
          current.draftEpoch !== previous.draftEpoch ||
          current.workspaceRoot !== previous.workspaceRoot
        )
          return;
        startNewWorkingSession();
        goToScreen("new-session");
      })
      .catch((error: unknown) =>
        notify.error("Could not save the current draft", {
          description: error instanceof Error ? error.message : undefined,
        }),
      );
  };

  const globalHandlers: CapabilityHandlerMap = {
    "session.new": newSession,
    "settings.open": () => {
      if (settingsPageFromRoute(window.location.hash.replace(/^#/u, "")) === null) openSettings();
      else closeSettings();
    },
    "workspace.switch": () => {
      if (workspaceBlocked) notify.info(workspaceBlocked);
      else void chooseWorkspace();
    },
    "sidebar.toggle": () => {
      useLayout.getState().toggleSidebar();
    },
    "terminal.toggle": () => {
      if (!readOnly) useLayout.getState().toggleTerminal();
    },
    "rightPanel.toggle": () => {
      useLayout.getState().toggleRightPanel();
    },
    "chat.submit": submitComposer,
    "chat.cancel": readOnly ? undefined : interruptRun,
  };
  useShortcuts("global", showOnboarding || isDevRoute ? {} : globalHandlers);
  useEffect(() => {
    if (!settingsRead || showOnboarding || isDevRoute) return;
    const abort = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const refresh = async () => {
      try {
        const capabilities = await readRuntimeCapabilities(abort.signal);
        if (abort.signal.aborted) return;
        setRuntimeCapabilities(capabilities);
        if (capabilities.status !== "ready") timer = setTimeout(() => void refresh(), 5_000);
      } catch {
        // An aborted probe belongs to a previous workspace or mount.
      }
    };
    void refresh();
    return () => {
      abort.abort();
      clearTimeout(timer);
    };
  }, [settingsRead, showOnboarding, isDevRoute, workspaceRoot]);

  /* One read of every screen's producers, on mount.
   *
   * Kicked here rather than inside the screens for two reasons: each screen is a pure
   * render of its own store and its test drives that store directly, so a fetch inside
   * one would put mocked services under a presentational test; and this is where the
   * load belongs to *start* — the stores are module singletons, so a later screen
   * switch does not re-run it.
   *
   * `loadWorkingPage` runs even while Overview is showing, because the titlebar's
   * breadcrumb names the real workspace folder and that is the read which finds it.
   *
   * Deliberately not polled. Instructions alone costs the gateway a full `os.walk`
   * plus up to 200 file reads, and the runtime's MCP read re-reconciles peers. Both
   * loaders swallow their own failures, so the voids are not dropped errors.
   *
   * Held back during onboarding: there is no workspace root to read yet, and §3.6 is the step that
   * sets one. `showOnboarding` in the deps is what makes them run once the flow releases the app. */
  useEffect(() => {
    setOverviewReady(false);
    if (isDevRoute || showOnboarding || !settingsRead) return;
    let live = true;
    // Desktop_Core answers this one, not the sidecar: the workspace root and the model registries are
    // local, so this must not wait behind a service that may still be starting.
    /* Overview reads Workspace_Services, and on a cold start the sidecar is often still coming up. Neither
     * loader retries, so the first failed read used to leave Overview empty for the life of the window.
     * `resolveAgentPort` polls `/health` until it answers (30s ceiling) and resolves immediately outside
     * Tauri, so this waits exactly as long as there is something to wait for. */
    void (async () => {
      await Promise.all([loadWorkingPage(), resolveAgentPort().catch(() => null)]);
      if (live) setOverviewReady(true);
    })();
    return () => {
      live = false;
    };
  }, [isDevRoute, showOnboarding, settingsRead]);

  useOverviewWorkspace(
    workspaceRoot,
    overviewReady && settingsRead && !isDevRoute && !showOnboarding,
  );

  if (DevPage) {
    return (
      <Suspense fallback={<div className="h-full bg-bg-1" />}>
        <DevPage />
      </Suspense>
    );
  }

  // Not a spinner: this is one `invoke` on a window that has not painted anything yet, and a
  // flash of chrome that is replaced by a wizard is worse than a frame of the background.
  if (!settingsRead) return <div className="h-full w-full bg-bg-0" />;

  if (showOnboarding)
    return (
      <Suspense fallback={<div className="h-full bg-bg-0" />}>
        <OnboardingFlow />
      </Suspense>
    );

  const runBlocked = submissionIssue();
  const openActivity = () => goToScreen("activity");

  /* Every destination on Overview now has somewhere to go, the settings deep links included.
   *
   * `enterAgentChat` runs before the screen changes because it is what puts the user's own
   * words in the transcript and opens the event subscription: routing first would mount
   * §2.3 on an empty store for one frame. `loadActivity` runs on the same beat and for the
   * same reason, and it is kicked here rather than in the mount effect above because it is a
   * second, larger read of the diary (200 runs against Overview's 20) for a screen the user
   * may never open — and re-reading it on each visit is the point of a history screen. */
  /* `SettingsPopup` is a sibling of the shell, not a screen inside it — 04-settings-shell.md
   * §"Frame": "The page behind it stays mounted and is dimmed — the popup is a portal overlay, not a
   * route swap." It reads its own open state off the route and owns ⌘,, so there is nothing to thread
   * through here beyond the three things that *open* it. */
  return (
    <>
      <AppShell
        crumb={crumbFor(screen, workspaceRoot)}
        view={SIDEBAR_VIEW[screen]}
        onNew={newSession}
        titlebar={{
          onRun: () => void submitComposer(),
          runBlocked,
          onOpenActivity: openActivity,
          onBack: navigation.back.length ? () => moveNavigation("back") : undefined,
          onForward: navigation.forward.length ? () => moveNavigation("forward") : undefined,
        }}
        /* Live rows attach their stream; settled rows reopen the durable diary. */
        onSelectSession={openSidebarSession}
        onNavigate={(view, opener) => {
          if (view === "overview") goToScreen("overview");
          if (view === "chats") goToScreen("new-session");
          if (view === "settings") openSettings(undefined, opener);
        }}
      >
        <div className="flex h-full min-h-0 flex-col">
          {navigation.failure ? (
            <div
              role="alert"
              className="flex shrink-0 items-center justify-between gap-2 border-b border-border px-3 py-2 text-[11.5px] text-del"
            >
              {navigation.failure.message}
              <Button size="sm" variant="secondary" onClick={navigation.failure.retry}>
                Retry navigation
              </Button>
            </div>
          ) : null}
          <div className="min-h-0 flex-1">
            {/* One boundary around the screen slot: a render that throws keeps the shell and offers a retry
            instead of unmounting the window to a blank page (06-polish.md §6.1's spirit). Keyed by screen,
            so navigating away clears a crash rather than carrying it. */}
            <ErrorBoundary label={SCREEN_LABEL[screen]} resetKey={screen}>
              {/* One boundary for the four lazy screens. The fallback is for a first visit that somehow reaches
            here unresolved: `goToScreen` awaits the module *before* moving the store, so in the normal path
            `React.lazy` already has it and this never paints — which is also what keeps a synchronous store
            update from suspending a boundary with content on screen (`screens/lazy.ts`). */}
              <Suspense fallback={<div className="h-full w-full bg-bg-0" />}>
                {screen === "review" ? (
                  /* Settling routes back to §2.3: the decision resumes the pipeline, and what it actually
                   * wrote arrives as a transcript event, not as anything this screen can read. */
                  <LazyReviewDiff
                    onSettled={() => {
                      goToScreen("agent-chat");
                    }}
                  />
                ) : screen === "agent-chat" ? (
                  /* `loadReview` before the route, for the same reason `enterAgentChat` runs before its own:
                   * §2.4 is a pure render of its store, so it must be seeded before it mounts. */
                  <LazyAgentChat
                    onOpenReview={() => goToScreen("review")}
                    onSubmit={() => void submitComposer()}
                    submitBlocked={composerBlock}
                    browserFiles={!desktop}
                  />
                ) : screen === "new-session" ? (
                  <LazyWorkingPage
                    onSubmit={() => void submitComposer()}
                    submitBlocked={composerBlock}
                    browserFiles={!desktop}
                  />
                ) : screen === "activity" ? (
                  /* A past run opens in §2.3 with its transcript rebuilt from the diary. `void`, not awaited:
                   * the screen change is immediate and the frames arrive into the store behind it, which is the
                   * same order a live run's frames arrive in. */
                  <LazyActivity
                    onOpenSession={(sessionId, runId) => {
                      goToConversation({ sessionId, runId: runId ?? null });
                    }}
                    onOpenRun={(runId, title) => {
                      goToConversation({ sessionId: null, runId, title });
                    }}
                  />
                ) : (
                  <Overview
                    onStartSession={newSession}
                    onOpenRun={openSidebarSession}
                    onViewAllRuns={openActivity}
                    onOpenSettings={openSettings}
                  />
                )}
              </Suspense>
            </ErrorBoundary>
          </div>
        </div>
      </AppShell>
      <Suspense fallback={null}>
        <SettingsPopup />
        {/* Global, so ⌘K works over any screen and over the settings popup. */}
        <CommandPalette
          handlers={globalHandlers}
          browserFiles={!desktop}
          capabilities={{
            services: { runtime: runtimeCapabilities },
            blockers: {
              ...(runBlocked ? { "chat.submit": runBlocked } : {}),
              ...(workspaceBlocked ? { "workspace.switch": workspaceBlocked } : {}),
              ...(readOnly
                ? {
                    "session.new": "This shared session is read-only.",
                    "terminal.toggle": "The terminal is available in the workspace window.",
                  }
                : {}),
              ...(!isLive(chat) ? { "chat.cancel": "There is no active run to cancel." } : {}),
            },
          }}
        />
      </Suspense>
    </>
  );
}
