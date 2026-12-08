/**
 * Settings → Editor & Terminal — 05-settings-pages.md §5.5, frame `png/20-settings-editor-terminal.png`.
 *
 * | Row | Producer |
 * |---|---|
 * | Word wrap | `components/CodePopup.tsx`'s source view, which reads the key directly |
 * | Docked height | `--h-terminal-dock`, written by `lib/appearance.ts`; `TerminalDock`'s `h-dock` follows |
 * | Scrollback | `lib/terminal-manager.ts` passes it to xterm at construction |
 * | Open files in | **one mode** — the popup is the only viewer this build has |
 * | Tab width, Show whitespace | **none** — the viewer renders text, not an editor model |
 * | Shell | **none writable** — the terminal inherits the agent host's shell |
 * | Audible bell | **none** — xterm's bell is not wired to anything |
 * | Open in editor command | **none** — no surface opens an external editor |
 *
 * The three that are real are the three that change something you can see: a wrapped line, a taller
 * dock, a longer buffer. The rest say why they cannot, which on a page about an editor that was deleted
 * in the rebuild is the more useful answer than a control that stores a number nobody reads.
 */

import { Section, SettingRow, SettingsCard, Toggle } from "@/components/ui";
import { DOCK_HEIGHT_KEY } from "@/lib/appearance";
import { TERMINAL_SCROLLBACK_KEY, WORD_WRAP_KEY } from "@/lib/settings";

import { RegistryRow } from "../RegistryRow";
import { SettingsPage } from "../SettingsPage";

export function EditorTerminalPage() {
  return (
    <SettingsPage title="Editor & Terminal">
      <Section title="Diff & code viewer">
        <SettingsCard>
          <SettingRow
            title="Open files in"
            description="Popup keeps the chat visible behind the viewer."
            control={<span className="font-mono text-[11px] text-text-1">Popup viewer</span>}
          />
          <SettingRow
            title="Tab width"
            description="The viewer renders the file's own bytes; it has no editor model to re-indent."
            disabled
            control={<span className="font-mono text-[11px] text-text-3">2 spaces</span>}
          />
          <RegistryRow k={WORD_WRAP_KEY} />
          <SettingRow
            title="Show whitespace"
            description="Render tabs and trailing spaces as glyphs."
            disabled
            control={
              <Toggle
                checked={false}
                disabled
                title="The source view has no glyph layer; this needs the Monaco editor the rebuild removed."
                aria-label="Show whitespace"
              />
            }
          />
        </SettingsCard>
      </Section>

      <Section title="Terminal">
        <SettingsCard>
          <SettingRow
            title="Shell"
            description="Panes inherit the shell Agent_Runtime was started with; it takes no override from here."
            disabled
            control={<span className="font-mono text-[11px] text-text-3">Agent host default</span>}
          />
          <RegistryRow k={DOCK_HEIGHT_KEY} />
          <RegistryRow k={TERMINAL_SCROLLBACK_KEY} />
          <SettingRow
            title="Audible bell"
            description="Beep when a long command finishes."
            disabled
            control={
              <Toggle
                checked={false}
                disabled
                title="xterm's bell event is not connected to an audio path in this build."
                aria-label="Audible bell"
              />
            }
          />
        </SettingsCard>
      </Section>

      <Section title="External editor">
        <SettingsCard>
          <SettingRow
            title="Open in editor command"
            description="Nothing in this build opens a file outside the popup viewer, so there is no click for this to answer."
            disabled
            control={
              <span className="font-mono text-[11px] text-text-3">code -g {"{file}:{line}"}</span>
            }
          />
        </SettingsCard>
      </Section>
    </SettingsPage>
  );
}
