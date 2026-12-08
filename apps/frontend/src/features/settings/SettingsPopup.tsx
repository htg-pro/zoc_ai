/**
 * The settings popup — 04-settings-shell.md, frame `png/05-settings-general.png`.
 *
 * ## An overlay over the screen the user was on, not a screen of its own
 *
 * §"Frame": "The page behind it stays mounted and is dimmed — the popup is a portal overlay, not a
 * route swap." So `App.tsx` renders this *beside* `AppShell` rather than instead of it, and the popup's
 * open state is the route: `settingsPageFromRoute(route) !== null`. Nothing holds a second `open`
 * boolean that could disagree with the address bar.
 *
 * `Dialog.Root` is modal, so the backdrop, the focus trap, Esc, and "focus returns to the trigger" all
 * come from Radix — the same argument `components/CodePopup.tsx` already makes for the two other
 * popups in the app. §"Header"'s "Esc closes, focus returns to the trigger" is therefore a claim about
 * a dependency the app already ships, not about code here.
 *
 * ## Three keyboard contracts, and where each one lives
 *
 * | Chord | Scope | Why there |
 * |---|---|---|
 * | ⌘, / Ctrl+, | window | has to open the popup when nothing is open, so it cannot live inside it |
 * | ↑ / ↓ | the rail | §"Acceptance": arrows move within the rail, Tab still leaves it |
 * | ⌃⇧R, ⌃⇧H | the popup | the export prints these two hints; `pageForShortcut` is what makes them true |
 *
 * ↑/↓ move *focus* and a `<button>` activates itself on Enter, so §"Acceptance"'s "↑/↓ + Enter" needs
 * no Enter handler — adding one would double-fire the click.
 *
 * ## The account block names no user
 *
 * The export writes "sanjeev · on this machine" under "Local account". The first half is the name of
 * the machine the design was shot on and this app has no account producer at all — no sign-in, no
 * profile command, nothing that could answer it — so the row says what is true ("on this machine") and
 * invents no identity. `MISSING` would be worse here than saying less: a `—` where a name goes reads
 * as a failed read rather than as an app with no accounts.
 */

import * as Dialog from "@radix-ui/react-dialog";
import { Fragment, useRef, type KeyboardEvent } from "react";

import { useHashRoute } from "@/dev/use-hash-route";
import { useShortcuts } from "@/keyboard/shortcuts";
import { rovingDirection, rovingNext } from "@/lib/roving";
import { cn } from "@/lib/utils";

import { SettingsPageBody } from "./pages";
import {
  captureSettingsFocus,
  closeSettings,
  openSettings,
  restoreSettingsFocus,
  settingsNavItem,
  settingsPageFromRoute,
  SETTINGS_GROUPS,
  SETTINGS_NAV,
  type SettingsNavItem,
} from "./settingsNav";

export function SettingsPopup() {
  const route = useHashRoute();
  const page = settingsPageFromRoute(route);
  const railRef = useRef<HTMLElement>(null);

  /* ⌃⇧R and ⌃⇧H — the two chords the rail prints — through the one registry (06-polish.md §6.2).
   * Handlers only while the popup is open: the component is always mounted, and a chord that jumped to
   * Settings → Runtime from anywhere in the app would be a global shortcut the rail never advertised.
   * ⌘, is `App`'s, and Escape is Radix's; nothing here attaches a listener of its own. */
  useShortcuts(
    "popup",
    page === null
      ? {}
      : {
          "settings.runtime": () => {
            openSettings("runtime");
          },
          "settings.hardware": () => {
            openSettings("hardware");
          },
        },
  );

  /* Arrow keys move focus between rail items. Read from the DOM rather than from a ref array: the
   * document order *is* the rail order, so a group inserted between two others cannot put the
   * keyboard order out of step with the drawn one. `rovingNext` skips disabled entries and wraps —
   * it is the same arithmetic the Segmented control and the model cards use. */
  const onRailKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    const direction = rovingDirection(event.key);
    if (direction === null) return;
    const items = [
      ...(railRef.current?.querySelectorAll<HTMLButtonElement>("[data-rail-item]") ?? []),
    ];
    const from = items.findIndex((item) => item === document.activeElement);
    const next = rovingNext(items, from, direction);
    if (next < 0) return;
    event.preventDefault();
    items[next]?.focus();
  };

  return (
    <Dialog.Root
      open={page !== null}
      onOpenChange={(open) => {
        if (!open) closeSettings();
      }}
    >
      <Dialog.Portal>
        <Dialog.Overlay className="fixed inset-0 z-40 bg-backdrop backdrop-blur-[8px]" />
        <Dialog.Content
          aria-describedby={undefined}
          onOpenAutoFocus={() => captureSettingsFocus()}
          onCloseAutoFocus={(event) => {
            event.preventDefault();
            restoreSettingsFocus();
          }}
          /* 14px is the export's own radius for this frame, one step softer than the two code popups'
             `rounded-popover`. Capped at the viewport for the reason `CodePopup` gives: the design's
             frames are 1600×1000 and a smaller window would clip the rail off the left edge. */
          className="fixed left-1/2 top-1/2 z-50 flex h-[var(--h-settings-popup)] max-h-[calc(100vh-24px)] w-[var(--w-settings-popup)] max-w-[calc(100vw-24px)] -translate-x-1/2 -translate-y-1/2 flex-row overflow-hidden rounded-[14px] border border-border-2 bg-bg-1 shadow-2xl"
        >
          <nav
            ref={railRef}
            aria-label="Settings pages"
            onKeyDown={onRailKeyDown}
            className="zoc-scroll flex w-[58px] shrink-0 flex-col gap-[3px] overflow-y-auto border-r border-border bg-bg-0 px-1 pb-3 pt-3.5 sm:w-[250px] sm:px-3"
          >
            {/* §6.3: "the rail is a `nav` + `ul`". One list per group, each labelled by its heading, so
                the reading is "System, list, 7 items" rather than 21 loose buttons. */}
            {SETTINGS_GROUPS.map((group) => (
              <Fragment key={group}>
                <h3
                  id={`settings-group-${group}`}
                  className="hidden h-[26px] shrink-0 items-center px-[9px] font-ui text-[10.5px] font-semibold tracking-[0.7px] text-text-3 sm:flex"
                >
                  {group}
                </h3>
                <ul aria-labelledby={`settings-group-${group}`} className="flex flex-col gap-[3px]">
                  {SETTINGS_NAV.filter((item) => item.group === group).map((item) => (
                    <li key={item.id}>
                      <RailItem item={item} active={item.id === page} />
                    </li>
                  ))}
                </ul>
              </Fragment>
            ))}

            <div className="min-h-3 flex-1" />

            <div className="hidden h-[46px] shrink-0 items-center gap-[10px] border-t border-border px-[9px] sm:flex">
              <div className="size-[24px] shrink-0 rounded-full border border-border-2 bg-bg-3" />
              <div className="flex min-w-0 flex-col gap-[2px]">
                <span className="font-ui text-[11.5px] font-medium text-text-1">Local account</span>
                <span className="font-mono text-[9.5px] text-text-3">on this machine</span>
              </div>
            </div>
          </nav>

          <div className="flex min-w-0 flex-1 flex-col">
            {page === null ? null : (
              <>
                {/* The dialog's accessible name. `SettingsPage` draws the visible one, and keeping the
                    Radix title here is what lets a page render outside a dialog in its own test. */}
                <Dialog.Title className="sr-only">{settingsNavItem(page).label}</Dialog.Title>
                <SettingsPageBody page={page} />
              </>
            )}
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

function RailItem({ item, active }: { item: SettingsNavItem; active: boolean }) {
  const Icon = item.icon;
  return (
    <button
      data-rail-item
      type="button"
      // One tab stop for the whole rail, arrows within it — 06-polish.md §6.2's contract, which
      // `lib/roving.ts` names this rail as one of the four users of.
      tabIndex={active ? 0 : -1}
      aria-current={active ? "page" : undefined}
      onClick={() => {
        openSettings(item.id);
      }}
      className={cn(
        "flex h-[29px] w-full shrink-0 items-center justify-center gap-[10px] rounded-chip px-[9px] text-left transition-colors duration-fast ease-out sm:justify-start",
        active ? "bg-accent" : "hover:bg-bg-3",
      )}
    >
      <Icon
        size={15}
        strokeWidth={1.9}
        className={active ? "shrink-0 text-on-accent" : "shrink-0 text-text-2"}
        aria-hidden
      />
      <span
        className={cn(
          "hidden min-w-0 flex-1 truncate font-ui text-[12.5px] sm:block",
          active ? "font-medium text-on-accent" : "text-text-2",
        )}
      >
        {item.label}
      </span>
      {item.hint === undefined ? null : (
        <span
          className={cn(
            "hidden shrink-0 font-mono text-[9.5px] sm:block",
            active ? "text-on-accent" : "text-text-3",
          )}
        >
          {item.hint}
        </span>
      )}
    </button>
  );
}
