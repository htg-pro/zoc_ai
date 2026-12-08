/**
 * The settings rail, defined once — 04-settings-shell.md §"Rail" and §"Routing & state".
 *
 * "The rail is a list definition in one file that the router, the rail and the Overview deep links all
 * read — no duplicated label/icon/id triplets." So this module is the only place a settings page is
 * named: {@link SettingsPopup} draws from it, {@link settingsPageFromRoute} routes from it, and
 * `screens/Overview.tsx` takes both its page type and its row icons from it rather than keeping a
 * second copy of seven of them.
 *
 * `SettingsPageId` is *derived* from the array rather than declared beside it, which is what makes the
 * "no duplicated triplets" rule hold at the type level: adding a page is one line, and forgetting to
 * widen a union is not a thing that can happen.
 *
 * ## Two labels are not the export's
 *
 * The export draws "Plugins", and the rail here says **Extensions**. That is not a transcription slip:
 * `src/__tests__/vocabulary.test.ts` fails the build on the word, because the shipped app already made
 * the choice — `lib/commands.ts` runs `openSettings("extensions")` and the palette files contributed
 * commands under an Extensions category. `screens/Overview.tsx` carries the long version of this
 * argument. The slug is `extensions` for the same reason.
 *
 * ## The two mono hints are real keys
 *
 * The export prints `⌃⇧R` and `⌃⇧H` beside Runtime and Hardware. {@link pageForShortcut} reads them
 * back out of the same field the rail draws, so the popup cannot advertise a chord it does not
 * implement — and adding a hint to a third page implements it by writing it down.
 */

import {
  Activity,
  Bot,
  CodeXml,
  Cpu,
  FileText,
  FlaskConical,
  GitBranch,
  Keyboard,
  Lock,
  MessageSquare,
  Palette,
  Plug,
  Puzzle,
  RadioTower,
  Server,
  Settings,
  ShieldCheck,
  SlidersHorizontal,
  Sparkles,
  SquareTerminal,
  Webhook,
  Wrench,
  type LucideIcon,
} from "lucide-react";

/** The rail's three headings, in the order the export stacks them. */
export const SETTINGS_GROUPS = ["Settings", "System", "Customizations"] as const;

export type SettingsGroup = (typeof SETTINGS_GROUPS)[number];

/**
 * The shape each entry satisfies. Deliberately `id: string` rather than the page union — the union is
 * derived from the list below, and a self-reference would be circular.
 */
interface SettingsNavShape {
  id: string;
  label: string;
  icon: LucideIcon;
  group: SettingsGroup;
  /** Mono chord printed on the right of the row, and implemented by {@link pageForShortcut}. */
  hint?: string;
}

const NAV = [
  { id: "general", label: "General", icon: Settings, group: "Settings" },
  { id: "appearance", label: "Appearance", icon: Palette, group: "Settings" },
  { id: "chat", label: "Chat", icon: MessageSquare, group: "Settings" },
  { id: "model-defaults", label: "Model Defaults", icon: SlidersHorizontal, group: "Settings" },
  { id: "editor-terminal", label: "Editor & Terminal", icon: SquareTerminal, group: "Settings" },
  { id: "keyboard", label: "Keyboard", icon: Keyboard, group: "Settings" },
  { id: "integrations", label: "Integrations", icon: Plug, group: "Settings" },

  { id: "runtime", label: "Runtime", icon: Activity, group: "System", hint: "⌃⇧R" },
  { id: "hardware", label: "Hardware", icon: Cpu, group: "System", hint: "⌃⇧H" },
  { id: "permissions", label: "Permissions", icon: ShieldCheck, group: "System" },
  { id: "git-worktrees", label: "Git & Worktrees", icon: GitBranch, group: "System" },
  { id: "privacy", label: "Privacy", icon: Lock, group: "System" },
  // P4 item 24. In System rather than Customizations: a share opens a socket on the LAN, which is a
  // property of this machine, not a preference about how the agent behaves.
  { id: "remote", label: "Remote", icon: RadioTower, group: "System" },
  { id: "developer", label: "Developer", icon: CodeXml, group: "System" },
  { id: "advanced", label: "Advanced", icon: FlaskConical, group: "System" },

  { id: "agents", label: "Agents", icon: Bot, group: "Customizations" },
  { id: "skills", label: "Skills", icon: Sparkles, group: "Customizations" },
  { id: "instructions", label: "Instructions", icon: FileText, group: "Customizations" },
  { id: "hooks", label: "Hooks", icon: Webhook, group: "Customizations" },
  { id: "mcp-servers", label: "MCP Servers", icon: Server, group: "Customizations" },
  { id: "extensions", label: "Extensions", icon: Puzzle, group: "Customizations" },
  { id: "tools", label: "Tools", icon: Wrench, group: "Customizations" },
] as const satisfies readonly SettingsNavShape[];

/** Every page the rail can show. Derived, so adding an entry above is the whole change. */
export type SettingsPageId = (typeof NAV)[number]["id"];

export interface SettingsNavItem extends SettingsNavShape {
  id: SettingsPageId;
}

/* The widened view is what everything reads. `as const` gives each entry its own literal type, which
 * is what derives the union above — but it also means an entry without a `hint` has no such property
 * at all, and `item.hint` would not compile across the union. */
export const SETTINGS_NAV: readonly SettingsNavItem[] = NAV;

/** The page ⌘, and the sidebar's Settings item open, and what a bare `/settings` resolves to. */
export const FIRST_SETTINGS_PAGE: SettingsPageId = NAV[0].id;

const BY_ID = new Map<string, SettingsNavItem>(SETTINGS_NAV.map((item) => [item.id, item]));

/** The rail entry for a page — its label is also the popup header's title. */
export function settingsNavItem(page: SettingsPageId): SettingsNavItem {
  // Non-null by construction: `SettingsPageId` is the union of the keys this map was built from.
  return BY_ID.get(page)!;
}

const PREFIX = "/settings";

export function routeForSettings(page: SettingsPageId): string {
  return `${PREFIX}/${page}`;
}

/**
 * The page a hash route names, or `null` when the route is not ours.
 *
 * A bare `/settings` opens the first page, because that is where ⌘, lands. An unknown slug is `null`
 * rather than the first page, for the reason `features/onboarding/steps.ts` gives about the same
 * choice: silently rewriting `/settings/hardwear` to General loses a bookmark without saying so.
 */
export function settingsPageFromRoute(route: string): SettingsPageId | null {
  const trimmed = route.replace(/\/+$/u, "");
  if (trimmed === PREFIX) return FIRST_SETTINGS_PAGE;
  if (!trimmed.startsWith(`${PREFIX}/`)) return null;
  return BY_ID.get(trimmed.slice(PREFIX.length + 1))?.id ?? null;
}

/**
 * The page a `⌃⇧<key>` chord opens, read back out of the hint the rail draws.
 *
 * Case-folded on the way in: the keystroke arrives as `"R"` when Shift is held, and `"r"` when the
 * platform reports the unshifted key.
 */
export function pageForShortcut(key: string): SettingsPageId | null {
  const needle = `⌃⇧${key.toUpperCase()}`;
  return SETTINGS_NAV.find((item) => item.hint === needle)?.id ?? null;
}

/* The popup's open/closed state *is* the route (§"Routing & state": "`/settings/:page` is a real route
 * so deep links work"), so these two are the whole API for opening and closing it. Nothing else needs
 * to know how the address is spelled. */

let settingsOpener: HTMLElement | null = null;

export function captureSettingsFocus(opener = document.activeElement): void {
  if (!settingsOpener && opener instanceof HTMLElement && opener !== document.body)
    settingsOpener = opener;
}

export function openSettings(
  page: SettingsPageId = FIRST_SETTINGS_PAGE,
  opener = document.activeElement,
): void {
  if (settingsPageFromRoute(window.location.hash.slice(1)) === null) {
    settingsOpener = null;
    captureSettingsFocus(opener);
  }
  window.location.hash = routeForSettings(page);
}

/** Hands the address back to the screen behind the overlay, which never stopped being mounted. */
export function closeSettings(): void {
  window.location.hash = "";
}

export function restoreSettingsFocus(): void {
  const opener = settingsOpener;
  settingsOpener = null;
  if (opener?.isConnected) opener.focus();
  if (document.activeElement !== opener) document.getElementById("zoc-main")?.focus();
}
