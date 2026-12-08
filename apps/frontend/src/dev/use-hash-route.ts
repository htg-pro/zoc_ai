import { useEffect, useState } from "react";

/* Hash routes, so no router dependency and no history plumbing:
 *
 *   #/dev/primitives     every primitive in every state (00-foundation.md)
 *   #/dev/states         skeleton / empty / error surfaces (06-polish.md §6.1)
 *   #/onboarding/:step   the first-run flow, "reachable by URL" (03-onboarding.md §3.0)
 *   #/settings/:page     the settings popup, so deep links work (04-settings-shell.md)
 *
 * The app's own seven screens are *not* routed — they are sidebar selections inside one
 * frameless window and live in `screens/nav.ts`. The two routed surfaces are the two the
 * design pack asks to be addressable, and both keep the store as their render source.
 */
export function useHashRoute(): string {
  const [hash, setHash] = useState(() => window.location.hash);
  useEffect(() => {
    const onChange = () => setHash(window.location.hash);
    window.addEventListener("hashchange", onChange);
    return () => window.removeEventListener("hashchange", onChange);
  }, []);
  return hash.replace(/^#/, "");
}
