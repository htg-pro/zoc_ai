/**
 * Settings → Keyboard — 05-settings-pages.md §5.6, frame `png/21-settings-keyboard.png`, and the surface
 * 06-polish.md §6.2 names: "Settings → Keyboard renders it".
 *
 * ## One registry, five sections
 *
 * "It" is `keyboard/shortcuts.ts`. Every row here is an entry in that file, grouped by its scope, and the
 * chord shown is the one {@link chordFor} resolves — the user's override when they have set one, the
 * registry's default otherwise. That is what makes this page a control rather than a table: the
 * dispatcher reads the same override store this page writes, so a rebind takes effect on the next
 * keystroke with no reload.
 *
 * The export draws three groups (Global / Chat / Review & terminal) and eleven rows. The registry has
 * five scopes, and its rows are the app's real bindings — including the ones the mockup does not list and
 * excluding the five it invents. A settings page that showed ⌘K for a chord nothing listens to would be
 * the one lie this screen cannot afford.
 *
 * ## Element shortcuts are shown, not editable
 *
 * Enter in a composer, Enter on an onboarding form, ⌘P inside the file viewer: those are the surface's
 * own native handling (`where: "element"` in the registry), so rebinding them here would store a chord
 * the dispatcher never reads. They are listed — this page is the answer to "what does Enter do" — with
 * the reason on hover.
 *
 * §6.2's conflict rule is `wouldConflict`'s: a chord already bound in the same scope is refused with the
 * name of the row that holds it, and nothing is stored.
 */

import { RotateCcw } from "lucide-react";
import { useEffect, useState } from "react";

import { Button, Kbd, Section, SettingsCard } from "@/components/ui";
import {
  chordFor,
  chordOf,
  formatShortcut,
  shortcutsInScope,
  SHORTCUTS,
  type Shortcut,
  type ShortcutScope,
} from "@/keyboard/shortcuts";
import { formatKeybinding } from "@/lib/keybinding-format";
import {
  isValidChord,
  loadOverrides,
  resetAllOverrides,
  resetOverride,
  setOverride,
  subscribeKeybindings,
  wouldConflict,
} from "@/lib/keybinding-overrides";

import { SettingsPage } from "../SettingsPage";

/** The scope headings, in the order the page reads best. */
const SECTIONS: readonly { scope: ShortcutScope; title: string }[] = [
  { scope: "global", title: "Global" },
  { scope: "chat", title: "Chat" },
  { scope: "editor", title: "Editor" },
  { scope: "terminal", title: "Terminal" },
  { scope: "review", title: "Review" },
  { scope: "onboarding", title: "Onboarding" },
  { scope: "popup", title: "Popups" },
];

/** Everything the registry knows, as the override store's minimal shape. */
const BINDABLES = SHORTCUTS.map((shortcut) => ({ id: shortcut.id, keybinding: shortcut.keys }));

export function KeyboardPage() {
  const overrides = useOverrides();
  const [capturing, setCapturing] = useState<string | null>(null);
  const [refused, setRefused] = useState<{ id: string; message: string } | null>(null);

  /* Capture mode: the next chord becomes the binding. Capture phase, because the point is to take the
   * keystroke before whatever it is currently bound to runs — rebinding ⌘J must not toggle the dock on
   * the way through. This is the one listener in the app that is not a shortcut: it reads a keystroke as
   * data rather than dispatching it, which `keyboard/__tests__/shortcuts.test.tsx` records. */
  useEffect(() => {
    if (capturing === null) return;
    const onKey = (event: KeyboardEvent) => {
      event.preventDefault();
      event.stopPropagation();
      if (event.key === "Escape") {
        setCapturing(null);
        return;
      }
      const chord = chordOf(event);
      if (chord === null || !isValidChord(chord)) return;

      const clash = wouldConflict(BINDABLES, capturing, chord, overrides);
      if (clash.length > 0) {
        const other = SHORTCUTS.find((shortcut) => shortcut.id === clash[0])?.label ?? clash[0]!;
        setRefused({ id: capturing, message: `${formatKeybinding(chord)} is already ${other}.` });
        setCapturing(null);
        return;
      }
      setOverride(capturing, chord);
      setRefused(null);
      setCapturing(null);
    };
    window.addEventListener("keydown", onKey, { capture: true });
    return () => window.removeEventListener("keydown", onKey, { capture: true });
  }, [capturing, overrides]);

  return (
    <SettingsPage
      title="Keyboard"
      actions={
        Object.keys(overrides).length === 0 ? undefined : (
          <Button
            size="sm"
            variant="secondary"
            icon={RotateCcw}
            onClick={() => {
              resetAllOverrides();
            }}
          >
            Reset all
          </Button>
        )
      }
    >
      {SECTIONS.map((section) => (
        <Section key={section.scope} title={section.title}>
          <SettingsCard>
            {shortcutsInScope(section.scope).map((shortcut) => (
              <ShortcutRow
                key={shortcut.id}
                shortcut={shortcut}
                chord={chordFor(shortcut, overrides)}
                overridden={shortcut.id in overrides}
                capturing={capturing === shortcut.id}
                refusal={refused?.id === shortcut.id ? refused.message : null}
                onCapture={() => {
                  setRefused(null);
                  setCapturing(shortcut.id);
                }}
              />
            ))}
          </SettingsCard>
        </Section>
      ))}
    </SettingsPage>
  );
}

interface ShortcutRowProps {
  shortcut: Shortcut;
  chord: string | null;
  overridden: boolean;
  capturing: boolean;
  refusal: string | null;
  onCapture: () => void;
}

/**
 * One 40px row: the action on the left, its caps on the right.
 *
 * A `<button>` around the caps rather than a click handler on the row, because "clicking the caps enters
 * capture mode" is §5.6's interaction and a keyboard user has to reach it with Tab — which a `div` with
 * an `onClick` does not give them.
 */
function ShortcutRow({
  shortcut,
  chord,
  overridden,
  capturing,
  refusal,
  onCapture,
}: ShortcutRowProps) {
  const editable = (shortcut.where ?? "window") === "window";
  const caps = chord === null ? [] : formatShortcut(shortcut).split("+");

  return (
    <div className="flex min-h-[40px] flex-col justify-center gap-1 py-1.5">
      <div className="flex flex-row items-center gap-4">
        <span className="min-w-0 flex-1 truncate font-ui text-[12.5px] text-text-1">
          {shortcut.label}
        </span>
        <button
          type="button"
          disabled={!editable}
          onClick={onCapture}
          aria-label={
            editable ? `Change the shortcut for ${shortcut.label}` : `${shortcut.label} shortcut`
          }
          title={
            editable
              ? undefined
              : "Handled by the surface itself — a form's Enter, or a key inside the viewer — so there is no window binding to change."
          }
          className="flex shrink-0 flex-row items-center gap-1 rounded-chip px-1 py-0.5 transition-colors duration-fast ease-out enabled:hover:bg-bg-3 disabled:cursor-default"
        >
          {capturing ? (
            <span className="font-ui text-[10.5px] text-accent">Press keys…</span>
          ) : caps.length === 0 ? (
            <span className="font-ui text-[10.5px] text-text-3">Not bound</span>
          ) : (
            caps.map((cap, index) => <Kbd key={`${cap}-${String(index)}`}>{cap}</Kbd>)
          )}
        </button>
        {overridden ? (
          <Button
            size="sm"
            variant="ghost"
            aria-label={`Reset the shortcut for ${shortcut.label}`}
            onClick={() => {
              resetOverride(shortcut.id);
            }}
          >
            Reset
          </Button>
        ) : null}
      </div>
      {refusal === null ? null : (
        <p role="alert" className="font-ui text-[10.5px] text-del">
          {refusal} Pick another chord.
        </p>
      )}
    </div>
  );
}

function useOverrides() {
  const [overrides, setOverrides] = useState(loadOverrides);
  useEffect(() => subscribeKeybindings(() => setOverrides(loadOverrides())), []);
  return overrides;
}
