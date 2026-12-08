/**
 * The microphone — R31, and the renderer for `features/chat/composer/voice-input.ts`.
 *
 * The control is absent, not disabled, when `agent.transcriptionBackend` names nothing this build can
 * do: `transcriptionBackendFor` answers `null` for every value but `browser`, and a mic button that
 * cannot listen is the dead control this pass exists to remove. So the setting is read through
 * `useStringSetting` — flip it in Settings and the button appears without a reload.
 *
 * Transcription replaces the draft rather than appending to it, because the backend reports the whole
 * utterance so far (final text plus the interim tail) on every result. Appending would repeat every
 * word as it firmed up.
 */

import { Mic } from "lucide-react";
import { useEffect, useRef, useState } from "react";

import { IconButton } from "@/components/ui";
import {
  transcriptionBackendFor,
  voiceErrorMessage,
  type TranscriptionSession,
} from "@/features/chat/composer/voice-input";
import { useStringSetting } from "@/lib/use-setting";

export function VoiceButton({ onTranscript }: { onTranscript: (text: string) => void }) {
  const setting = useStringSetting("agent.transcriptionBackend");
  const backend = transcriptionBackendFor(setting);
  const session = useRef<TranscriptionSession | null>(null);
  const [listening, setListening] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // A recogniser left running past the unmount keeps the microphone indicator lit.
  useEffect(
    () => () => {
      session.current?.stop();
      session.current = null;
    },
    [],
  );

  if (backend === null) return null;

  const toggle = () => {
    if (listening) {
      session.current?.stop();
      session.current = null;
      setListening(false);
      return;
    }
    setError(null);
    setListening(true);
    void backend
      .start({
        onTranscript,
        onError: (reason) => {
          setError(reason);
          setListening(false);
        },
        onEnd: () => {
          session.current = null;
          setListening(false);
        },
      })
      .then((started) => {
        session.current = started;
      })
      .catch((cause: unknown) => {
        setError(voiceErrorMessage(cause));
        setListening(false);
      });
  };

  return (
    <IconButton
      icon={Mic}
      label={listening ? "Stop dictating" : "Dictate"}
      tone={listening ? "accent" : "default"}
      active={listening}
      // The refusal is the one thing worth saying on the control itself: it is the whole reason the
      // button appeared to do nothing, and there is nowhere else on the bar to put a sentence.
      title={error ?? (listening ? "Listening — press to stop" : backend.label)}
      onClick={toggle}
    />
  );
}
