/**
 * The `/onboarding/:step` container — 03-onboarding.md §3.0.
 *
 * ## One window, not two
 *
 * §3.0 asks for "its own frameless window before the main app". `tauri.conf.json` declares one
 * window and it is already `decorations: false`, so the flow takes the whole surface of that window
 * rather than opening a second `WebviewWindow` — which would need its own Vite entry, its own
 * capability set and a hand-off protocol between two webviews, for a screen that `AppShell` replaces
 * the moment it finishes. "Frameless, before the main app, no sidebar and no right panel" is what
 * this renders; a second OS window is not what makes it true.
 *
 * ## The hash is the address, the store is the state
 *
 * "Every step reachable by URL" and "a refresh keeps progress" disagree whenever the hash and the
 * draft name different steps. The hash wins — it is the more recent explicit act — and `step` stays
 * the single value everything renders from, with one effect per direction keeping the two in step.
 * Both compare before they write, which is what stops the pair oscillating.
 */

import { useEffect, useRef } from "react";

import { useHashRoute } from "@/dev/use-hash-route";
import { useShortcuts } from "@/keyboard/shortcuts";
import { isTauri } from "@/lib/tauri-bridge";
import { openSettings } from "@/features/settings/settingsNav";

import { ApprovalsStep } from "./ApprovalsStep";
import { DownloadingStep } from "./DownloadingStep";
import { HardwareStep } from "./HardwareStep";
import { ModelStep } from "./ModelStep";
import { ReadyStep } from "./ReadyStep";
import { RuntimeStep } from "./RuntimeStep";
import { routeFor, stepFromRoute, walkFrom } from "./steps";
import { useOnboarding, watchDownloadProgress } from "./store";
import { WelcomeStep } from "./WelcomeStep";
import { WorkspaceStep } from "./WorkspaceStep";

export function OnboardingFlow() {
  const route = useHashRoute();
  const {
    step,
    goTo,
    download,
    downloadId,
    downloadStarting,
    finished,
    beginDownload,
    finish,
    finishWithoutAI,
    cancelFinish,
  } = useOnboarding();
  const routed = stepFromRoute(route);
  const browser = !isTauri();

  useEffect(() => () => cancelFinish(), [cancelFinish]);

  /* §3.4 lets the user walk on while the bytes are still coming, so the subscription belongs to the
   * flow and not to the step that draws it — leaving §3.4 must not stop the transfer it started.
   * `subscribeDownloadProgress` is a no-op outside Tauri, so this mounts the same in a browser. */
  useEffect(() => {
    let stop: (() => void) | null = null;
    let dropped = false;
    void watchDownloadProgress().then((off) => {
      if (dropped) off();
      else stop = off;
    });
    return () => {
      dropped = true;
      stop?.();
    };
  }, []);

  /* The two directions, and the one thing that stops them fighting.
   *
   * A first version compared before writing in both directions and still lost a race, which the browser
   * showed and the unit tests could not: navigate to `/onboarding/approvals` while the store is on
   * `welcome`, and in **one commit** the first effect schedules `goTo("approvals")` (a state update, so
   * asynchronous) while the second effect runs immediately with the *stale* `step` and writes
   * `/onboarding/welcome` back. The destination was overwritten by the origin, and every later
   * navigation was pinned to the first step.
   *
   * `written` is what breaks the tie: the store→URL effect records every address it writes, so the
   * URL→store effect can tell an address the *user* asked for from one the flow just published — and the
   * store→URL effect can stand down when the route names another real step it did not write, because
   * that is a navigation the effect above is already adopting.
   */
  const written = useRef<string | null>(null);

  // URL → store. The address bar is an input to the flow, which is what "reachable by URL" means.
  useEffect(() => {
    if (routed === null || routed === step) return;
    // Our own publication, which `step` already reflects; adopting it would be a no-op with a re-render.
    if (route === written.current) return;
    goTo(routed);
  }, [routed, route, step, goTo]);

  /* store → URL, so the address always names what is on screen and a refresh lands back on it.
   *
   * Guarded on the *resolved* step rather than on the string: `/onboarding` and `/onboarding/welcome`
   * are the same place, and rewriting one into the other would push a history entry for a navigation
   * that did not happen. Not once finished — the address is given up then, and re-asserting it would put
   * the flow back over the app. */
  useEffect(() => {
    if (finished) return;
    const resolved = stepFromRoute(route);
    if (resolved === step) {
      /* The address already names the step, however it got there — a first paint, an adoption, or our own
       * write. Recording it is what makes "the route disagrees with `step` but is the route we last
       * agreed on" mean "the store moved", which is the case a button press produces. Without this the
       * address never followed a Continue click, because the ref was still null. */
      written.current = route;
      return;
    }
    // A different real step that we did not write is the user navigating: let the adoption above win.
    if (resolved !== null && route !== written.current) return;
    written.current = routeFor(step);
    window.location.hash = written.current;
  }, [finished, route, step]);

  /* §3.0: "Escape never closes the window mid-download."
   *
   * Nothing binds Escape to a window close today, and this is what keeps it that way: capture phase,
   * so it takes the key before any handler the app grows later can see it. Only while bytes are
   * actually moving — swallowing Escape for the whole flow would break the dismissal every other
   * surface uses it for, and the criterion is about the download, not the wizard. */
  const active =
    downloadStarting || download?.state === "downloading" || download?.state === "verifying";
  useEffect(() => {
    if (!active) return;
    const swallow = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
    };
    window.addEventListener("keydown", swallow, { capture: true });
    return () => window.removeEventListener("keydown", swallow, { capture: true });
  }, [active]);

  const hasDownload = downloadId !== null || download !== null || downloadStarting;
  const walk = (delta: 1 | -1) => {
    const target = walkFrom(step, delta, hasDownload);
    if (target !== null) goTo(target);
  };
  const advance = () => walk(1);
  const back = () => walk(-1);

  /* §3.0's "Back → previous step" as a chord, from 06-polish.md §6.2's onboarding scope. Enter is not
   * here on purpose: every step is a `<form>`, so Enter already activates the primary CTA through the
   * browser's implicit submission, and a second binding would fire it twice. */
  useShortcuts("onboarding", { "onboarding.back": back });

  return (
    <div className="flex h-full w-full flex-col overflow-hidden bg-bg-0">
      {step === "welcome" ? (
        <WelcomeStep onContinue={advance} />
      ) : step === "hardware" ? (
        <HardwareStep onContinue={advance} onBack={back} onSkip={advance} />
      ) : step === "model" ? (
        <ModelStep
          browser={browser}
          onDownload={() => {
            void beginDownload();
            // `goTo` rather than `advance`: `hasDownload` above is this render's value, and
            // `beginDownload` has not been awaited, so the walk would still see the hole and step
            // over the very card it just started filling.
            goTo("download");
          }}
          /* A file already on disk needs no transfer, so this walks past §3.4 rather than showing a
           * progress card for a download that will never start. `advance` would land on it, because
           * `hasDownload` is false — which is exactly the dead screen `walkFrom` exists to avoid. */
          onUseLocal={() => goTo("runtime")}
          onSkip={() => goTo("runtime")}
          onBack={back}
        />
      ) : step === "download" ? (
        <DownloadingStep onContinue={advance} onBack={back} />
      ) : step === "runtime" ? (
        <RuntimeStep onContinue={advance} onBack={back} onSkip={advance} />
      ) : step === "workspace" ? (
        <WorkspaceStep browser={browser} onContinue={advance} onBack={back} onSkip={advance} />
      ) : step === "approvals" ? (
        <ApprovalsStep onContinue={advance} onBack={back} onSkip={advance} />
      ) : (
        <ReadyStep
          browser={browser}
          onFinish={() => {
            void finish().then((complete) => {
              // `App.tsx` gates on "onboarded *and* not on an /onboarding route", so the address has
              // to be handed back as well — otherwise the setting flips and the flow stays on screen
              // on top of the app it just released.
              if (complete) window.location.hash = "";
            });
          }}
          onWithoutAI={() => {
            void finishWithoutAI().then((complete) => {
              if (complete) window.location.hash = "";
            });
          }}
          onModels={() => {
            void finishWithoutAI().then((complete) => {
              if (complete) openSettings("model-defaults");
            });
          }}
          onBack={back}
          onJumpTo={goTo}
        />
      )}
    </div>
  );
}
