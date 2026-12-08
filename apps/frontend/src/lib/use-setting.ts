/**
 * Reading and writing one registry setting from a React surface — 05-settings-pages.md.
 *
 * In `lib/` rather than in `features/settings/`, because the settings pages are not the only readers:
 * §5.3 requires Agent Chat to obey four of these keys, §5.5 requires the file viewer to obey one, and
 * a screen reaching into a feature folder for a hook is the dependency direction that makes a feature
 * impossible to delete.
 *
 * "Every control is wired to a persisted settings store … no control is decorative." That store is
 * `lib/settings.ts`, which already does everything the prompt asks for: two scopes resolved
 * `default < user < workspace`, `coerce` as the schema check, `sanitizeScope` as the migration on load,
 * and a disk-backed file behind a synchronous cache. This module is only the React seam onto it.
 *
 * `useSyncExternalStore` rather than `useState` + an effect, because a setting has more than one
 * writer: the page, the palette, a profile preset, and (for a few keys) a keyboard shortcut. A
 * component that copied the value into local state would keep showing the old one after any of those.
 *
 * Writes go to the **user** scope. The workspace scope exists and outranks it, but no surface in the
 * design offers a scope switch, and silently writing the narrower scope would make a preference the
 * user set once follow them into no other workspace.
 */

import { useSyncExternalStore } from "react";

import {
  getSetting,
  setSetting,
  specFor,
  subscribeSettings,
  type SettingValue,
} from "@/lib/settings";

/** The effective value, re-rendering on any write to any scope. `undefined` only for an unknown key. */
export function useSetting(key: string): SettingValue | undefined {
  return useSyncExternalStore(subscribeSettings, () => getSetting(key));
}

export function useBoolSetting(key: string): boolean {
  return useSetting(key) === true;
}

/**
 * An enum/string setting as a string, falling back to the registered default.
 *
 * The fallback is the spec's rather than `""`: a `Select` handed an empty value renders its
 * placeholder, so a key that failed to resolve would draw as "nothing chosen" on a row that has a
 * value.
 */
export function useStringSetting(key: string): string {
  const value = useSetting(key);
  if (typeof value === "string") return value;
  const fallback = specFor(key)?.default;
  return typeof fallback === "string" ? fallback : "";
}

/**
 * A pick-list of numbers, stored as an `enum` of digit strings.
 *
 * Numeric options are `enum` rather than `number` on purpose: `coerce` then rejects any value outside
 * the list, which a `min`/`max` pair cannot do — "tab width 3" would validate and then confuse the
 * editor. The consumers that need arithmetic parse here, once.
 */
export function useNumberSetting(key: string): number {
  const raw = useSetting(key) ?? specFor(key)?.default;
  const parsed = typeof raw === "number" ? raw : Number(raw);
  return Number.isFinite(parsed) ? parsed : 0;
}

/** Persist to the user scope. Unknown keys and invalid values are dropped by `setSetting` itself. */
export function writeSetting(key: string, value: SettingValue): void {
  setSetting("user", key, value);
}
