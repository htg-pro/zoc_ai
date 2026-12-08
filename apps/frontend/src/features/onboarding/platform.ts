/**
 * The two facts §3.1's footer states about the build it is running in.
 *
 * Separate from the step because both are environment reads rather than copy, and the export's
 * "Version 0.9.2 · Linux x86_64" is neither — it is a screenshot of one machine.
 */

/**
 * The build's real version, from the one place that knows it.
 *
 * This used to be a hand-kept literal — and it had already drifted: it read `0.9.2` (the design
 * export's screenshot) while the repo was on `0.0.2`, so the very first line a new user read was
 * wrong. `vite.config.ts` already `define`s `__APP_VERSION__` from `apps/frontend/package.json`,
 * which `scripts/stamp_version.py` keeps in step with the root `VERSION` file, and Settings → General
 * was already reading it. One source, two surfaces, nothing to keep in sync by hand.
 */
export const APP_VERSION = __APP_VERSION__;

/**
 * `Linux x86_64` from what the browser will actually tell us.
 *
 * `navigator.platform` is deprecated but is the only field that carries the architecture; the modern
 * `userAgentData` replacement reports `"Linux"` with no machine. So: the new API for the OS, the old
 * one for the arch, and `MISSING` semantics if neither answers — a version line that invented
 * `x86_64` on an ARM build would be a wrong reading rather than a missing one.
 */
export function platformLabel(): string {
  if (typeof navigator === "undefined") return "unknown";
  const platform = navigator.platform ?? "";
  const os = /Mac/i.test(platform)
    ? "macOS"
    : /Win/i.test(platform)
      ? "Windows"
      : /Linux/i.test(platform)
        ? "Linux"
        : null;
  const arch = /x86_64|Win64|x64|Intel/i.test(platform)
    ? "x86_64"
    : /aarch64|arm64|ARM/i.test(platform)
      ? "arm64"
      : null;
  if (os === null) return "unknown";
  return arch === null ? os : `${os} ${arch}`;
}
