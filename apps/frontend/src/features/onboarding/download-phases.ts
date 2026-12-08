/**
 * §3.4's four-row checklist, derived from the download states that actually exist.
 *
 * ## Why the labels are not the export's labels
 *
 * `onboarding-screens.html` draws four rows: "Download from the mirror", "Verify the SHA-256
 * checksum", "Unpack into ~/.zoc/models", "Warm up 48 layers in VRAM". Three of them describe work
 * this app does not do:
 *
 *   - **No SHA-256.** `model_catalog.rs`'s `Verifying` state is R3.5 — "the stream closed and the
 *     byte count is being checked". A size check is a real check and worth showing; calling it a
 *     checksum would put a cryptographic guarantee on the screen that nothing computed.
 *   - **Nothing is unpacked, and the path is wrong twice.** A GGUF is the runnable artefact, and the
 *     models directory is {@link MODELS_DIR}, not `~/.zoc`.
 *   - **The warm-up is not in this step.** The step's own footnote says so: "ZOC will load the model
 *     automatically as soon as it lands" — after the flow, once `finish()` has written the
 *     `LocalModel`. So the fourth row is the registration, which *is* this flow's work.
 *
 * Each row maps to one distinct signal. A row that could never leave "queued" because nothing
 * reports it would be an animation, not a checklist.
 */

/** Where `model_catalog.rs` puts a finished download. */
export const MODELS_DIR = "~/.zoc-studio/models";

export type PhaseState = "done" | "active" | "queued" | "paused" | "failed";

export interface DownloadPhase {
  label: string;
  state: PhaseState;
}

/** The right-hand cell. The export's own words for the two states it drew. */
export const PHASE_LABEL: Record<PhaseState, string> = {
  done: "done",
  active: "in progress",
  queued: "queued",
  paused: "paused",
  failed: "failed",
};

const PHASES: readonly string[] = [
  "Download from the mirror",
  "Verify the download size",
  `Save into ${MODELS_DIR}`,
  "Register with the runtime",
];

const REGISTER_ROW = PHASES.length - 1;

/**
 * @param state the backend's `DownloadProgress.state`, or `null` before one arrives.
 * @param registered whether `finish()` has written the `LocalModel` — the last row's only signal.
 *
 * `error` fails the first unfinished row rather than trying to locate the failure: the state alone
 * does not say which stage threw, and the card renders `DownloadProgress.error` verbatim beside it.
 */
export function downloadPhases(state: string | null, registered: boolean): DownloadPhase[] {
  // `complete` means the bytes are on disk at `progress.path`: downloaded, size-checked, saved.
  const settled = state === "complete" ? 3 : state === "verifying" ? 1 : 0;
  const live: PhaseState =
    state === null || state === "queued" || state === "cancelled"
      ? "queued"
      : state === "paused"
        ? "paused"
        : state === "error"
          ? "failed"
          : "active";

  return PHASES.map((label, index) => ({
    label,
    state:
      index < settled
        ? "done"
        : index === REGISTER_ROW
          ? registered
            ? "done"
            : "queued"
          : index === settled
            ? live
            : "queued",
  }));
}
