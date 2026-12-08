/**
 * Settings → Appearance — 05-settings-pages.md §5.2, frame `png/17-settings-appearance.png`.
 *
 * Every control on this page writes a settings key that `lib/appearance.ts` applies to the document
 * root, which is what makes §5.2's acceptance true — "changing accent or density updates the whole app
 * instantly without reload" — for surfaces written after this page as well as before it.
 *
 * "Light must actually work … do not ship a broken light mode" is `styles/theme-light.css`: the same
 * token names re-declared under `:root[data-theme="light"]`, with the tone colours darkened for a white
 * background and the accent trio computed per theme. `src/__tests__/token-contrast.test.ts` measures
 * both palettes against the same pairs, so a light mode that is unreadable fails the build.
 *
 * One row is drawn disabled: **Titlebar**. `tauri.conf.json` declares `decorations: false` and the
 * window's own decorations are not in this build's capability set, so a Custom/System choice here would
 * be a control that cannot reach the window it names.
 */

import { Check } from "lucide-react";

import { RadioCardGroup, Section, SettingRow, SettingsCard, Toggle } from "@/components/ui";
import {
  ACCENT_KEY,
  ACCENTS,
  DENSITY_KEY,
  MONO_FONT_KEY,
  THEME_KEY,
  UI_FONT_KEY,
  ZOOM_KEY,
} from "@/lib/appearance";
import { REDUCE_MOTION_KEY } from "@/lib/settings";
import { cn } from "@/lib/utils";

import { RegistryRow } from "../RegistryRow";
import { SettingsPage } from "../SettingsPage";
import { useStringSetting, writeSetting } from "@/lib/use-setting";

const THEME_CARDS = [
  { value: "dark", title: "Dark", description: "The palette every screen was drawn against." },
  { value: "light", title: "Light", description: "The same tokens, re-declared for a white window." },
  { value: "system", title: "Follow system", description: "Track the OS preference as it changes." },
];

export function AppearancePage() {
  const theme = useStringSetting(THEME_KEY);
  const accent = useStringSetting(ACCENT_KEY);

  return (
    <SettingsPage title="Appearance">
      <Section title="Theme">
        <RadioCardGroup
          className="grid grid-cols-3"
          label="Theme"
          value={theme}
          onValueChange={(next) => {
            writeSetting(THEME_KEY, next);
          }}
          options={THEME_CARDS}
        />
      </Section>

      <Section title="Accent">
        <SettingsCard>
          <SettingRow
            title="Accent colour"
            description="Recolours actions and highlights only. Surfaces and text keep their own tokens."
            control={
              <div role="radiogroup" aria-label="Accent colour" className="flex flex-row items-center gap-2">
                {Object.entries(ACCENTS).map(([name, hex]) => (
                  <button
                    key={name}
                    type="button"
                    role="radio"
                    aria-checked={accent === name}
                    aria-label={name}
                    onClick={() => {
                      writeSetting(ACCENT_KEY, name);
                    }}
                    /* The swatch is the one place a raw colour is correct: it *is* the value being
                       picked, and reading it from the same table the applier uses is what keeps the
                       dot and the applied accent from ever disagreeing. */
                    style={{ backgroundColor: hex }}
                    className={cn(
                      "flex size-[26px] items-center justify-center rounded-full transition-transform duration-fast ease-out",
                      accent === name ? "ring-2 ring-text-0 ring-offset-2 ring-offset-bg-2" : "hover:scale-110",
                    )}
                  >
                    {accent === name ? (
                      <Check size={13} strokeWidth={2.4} className="text-on-accent" aria-hidden />
                    ) : null}
                  </button>
                ))}
              </div>
            }
          />
        </SettingsCard>
      </Section>

      <Section title="Interface">
        <SettingsCard>
          <RegistryRow k={DENSITY_KEY} />
          <RegistryRow k={UI_FONT_KEY} />
          <RegistryRow k={MONO_FONT_KEY} />
          <RegistryRow k={REDUCE_MOTION_KEY} />
          <RegistryRow k="editor.minimap" />
        </SettingsCard>
      </Section>

      <Section title="Window">
        <SettingsCard>
          <SettingRow
            title="Titlebar"
            description="This window is frameless by design; the OS titlebar is not available to switch back on."
            disabled
            control={
              <Toggle
                checked={false}
                disabled
                title="decorations: false is set in tauri.conf.json, and runtime decoration control is not in this build's capability set."
                aria-label="Titlebar"
              />
            }
          />
          <RegistryRow k={ZOOM_KEY} />
        </SettingsCard>
      </Section>
    </SettingsPage>
  );
}
