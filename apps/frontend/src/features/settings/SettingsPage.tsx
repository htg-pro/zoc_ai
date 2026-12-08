/**
 * The frame every settings page renders into — 04-settings-shell.md §"Header" and §"Body".
 *
 *   <SettingsPage title="Runtime" actions={<Button size="sm" variant="secondary">Copy Info</Button>}>
 *     <Section title="Server">…</Section>
 *   </SettingsPage>
 *
 * The two numbers in §"Body" are arithmetic, not decoration: 1050 main − 26 − 26 side padding = a
 * **998px** content box, and 880 popup − 58 header − 22 top − 26 bottom = **774px** of height. Pages
 * are written to fit that, which is why the design pairs short sections into two columns.
 *
 * `overflow-y-auto` is the §"Body" instruction taken literally — "if a page grows beyond it, scroll the
 * body, never the popup". A page that overflows scrolls its own content and leaves the rail, the header
 * and the frame where they are.
 *
 * ## No dialog context
 *
 * Nothing here comes from Radix, deliberately. Closing is `closeSettings()` — a route change, which is
 * what opening was — so the close control needs no `Dialog.Close`, and the dialog's accessible name is
 * the popup's own `sr-only` title. That keeps a page renderable, and therefore testable, on its own:
 * with `Dialog.Title` here, every one of the 21 page tests would have to mount the whole popup and
 * navigate the rail to get at one toggle.
 */

import { X } from "lucide-react";
import type { ReactNode } from "react";

import { IconButton } from "@/components/ui";

import { closeSettings } from "./settingsNav";

export interface SettingsPageProps {
  /** The header title. Always the rail's own label for the page — see `settingsNav.ts`. */
  title: string;
  /** Per-page header buttons, left of the close control: Runtime's "Copy Info", Hardware's "Community". */
  actions?: ReactNode;
  children: ReactNode;
}

export function SettingsPage({ title, actions, children }: SettingsPageProps) {
  return (
    <>
      <header className="flex h-[58px] shrink-0 items-center gap-3 border-b border-border px-3 sm:px-5">
        {/* The id is fixed rather than generated: exactly one settings page is mounted at a time, and the
            body below points at it to satisfy §6.3's "settings pages are `region`s with the page title as
            accessible name". */}
        <h2 id="zoc-settings-title" className="font-ui text-[17px] font-semibold text-text-0">
          {title}
        </h2>
        <div className="flex-1" />
        {actions ? (
          <div className="hidden shrink-0 items-center gap-2 sm:flex">{actions}</div>
        ) : null}
        {/* 30px and round, which is the export's own close button — `IconButton`'s 26px chip is the
            toolbar size and reads a size small at the head of a 1300px frame. */}
        <IconButton
          icon={X}
          label="Close settings"
          size={30}
          bordered
          className="rounded-full"
          onClick={closeSettings}
        />
      </header>

      <section
        role="region"
        aria-labelledby="zoc-settings-title"
        className="zoc-scroll flex min-h-0 flex-1 flex-col gap-5 overflow-y-auto px-3 pb-[26px] pt-[22px] sm:px-[26px]"
      >
        {children}
      </section>
    </>
  );
}
