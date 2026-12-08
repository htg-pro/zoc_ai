/**
 * Settings → Chat — 05-settings-pages.md §5.3, frame `png/18-settings-chat.png`.
 *
 * §5.3's acceptance is the strictest on the whole list: "These settings must visibly change Agent Chat
 * (2.3) — assert that in tests." Four of them do, and `__tests__/chat-settings.test.tsx` drives the
 * screen rather than the store to prove it:
 *
 * | Row | What changes in §2.3 |
 * |---|---|
 * | Send message with | the composer's Enter handler, through `sendsOnKey` |
 * | Show token counts | the run header's `tokensText` figure |
 * | Show thinking blocks | whether `BlockView` renders a `thinking` block at all |
 * | Wrap long code blocks | `CodeLines` wraps, or the card scrolls sideways |
 *
 * ## Message density is the same value Appearance sets
 *
 * The export draws a density control here *and* on Appearance. One of them has to be the copy, and a
 * second key would be the drift §5.14 warns about — so this row writes `appearance.density`, the key
 * `lib/appearance.ts` applies globally. Changing it here changes it there, which is the point.
 *
 * ## Three rows are drawn disabled
 *
 * Streaming is not optional: the transport is SSE and a non-streaming path does not exist. Clipboard
 * reads only ever happen inside a paste event, so there is nothing to switch off — and the description
 * says so, which is what §5.3 asks for. Transcript autosave belongs to Agent_Runtime's run store, which
 * takes no flag from here; redaction is deliberately not switchable, exactly as on Privacy.
 */

import { Section, SettingRow, SettingsCard, Toggle } from "@/components/ui";
import { DENSITY_KEY } from "@/lib/appearance";
import {
  SEND_WITH_KEY,
  SHOW_THINKING_KEY,
  SHOW_TOKEN_COUNTS_KEY,
  WRAP_CODE_KEY,
} from "@/lib/settings";

import { RegistryRow } from "../RegistryRow";
import { SettingsPage } from "../SettingsPage";

export function ChatPage() {
  return (
    <SettingsPage title="Chat">
      <Section title="Composing">
        <SettingsCard>
          <RegistryRow k={SEND_WITH_KEY} />
          <SettingRow
            title="Stream tokens as they arrive"
            description="The run transport is server-sent events; there is no batched mode to fall back to."
            control={
              <Toggle
                checked
                disabled
                title="Streaming is the only transport Agent_Runtime offers for a run."
                aria-label="Stream tokens as they arrive"
              />
            }
          />
          <RegistryRow k={SHOW_TOKEN_COUNTS_KEY} />
          <SettingRow
            title="Read the clipboard on paste"
            description="ZOC only ever sees the clipboard inside a paste you performed. Nothing reads it in the background, so there is nothing here to turn off."
            control={
              <Toggle
                checked={false}
                disabled
                title="No background clipboard read exists in this build."
                aria-label="Read the clipboard on paste"
              />
            }
          />
        </SettingsCard>
      </Section>

      <Section title="Rendering">
        <SettingsCard>
          <RegistryRow
            k={DENSITY_KEY}
            description="Shared with Settings → Appearance: one density for the transcript and the rest of the app."
          />
          <RegistryRow k={WRAP_CODE_KEY} />
          <RegistryRow k={SHOW_THINKING_KEY} />
        </SettingsCard>
      </Section>

      <Section title="Transcripts">
        <SettingsCard>
          <SettingRow
            title="Autosave transcripts"
            description="Every turn is persisted by Agent_Runtime as it happens. The run store owns the file and takes no flag from here."
            control={
              <Toggle
                checked
                disabled
                title="Turning this off needs a runtime flag; a preference here would not reach the writer."
                aria-label="Autosave transcripts"
              />
            }
          />
          <SettingRow
            title="Redact secrets"
            description="Masks tokens matching common credential patterns before a transcript is written. Always on."
            control={
              <Toggle
                checked
                disabled
                title="Not switchable, for the same reason as on Settings → Privacy: an off position is a way to write credentials to disk on purpose."
                aria-label="Redact secrets"
              />
            }
          />
        </SettingsCard>
      </Section>
    </SettingsPage>
  );
}
