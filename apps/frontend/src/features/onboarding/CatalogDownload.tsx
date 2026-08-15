/**
 * A one-click model download inside first run — ui-rebuild UR3.5, UR3.6, UR3.7.
 *
 * Feature: zoc-ui-rebuild, tasks 5.4 and 5.5.
 *
 * What replaced the three `huggingface.co` links the model step used to render. Those asked the user to
 * leave the app, find a file in a browser, download it, and come back to type its path — during the one
 * flow whose whole job is to get them to a working model. This downloads it in place: resolve the
 * repo's files, state the size and whether it fits, start, show bytes and an ETA, and register the
 * finished file as an ordinary `LocalModel`.
 *
 * ## No new registration path, and no new store
 *
 * `localModelFromDownload` is the same function Settings → Models registers a download with (R4.1), and
 * the record lands in the same `local-models` list a hand-browsed `.gguf` does. The wizard's own
 * `register-local-model` effect then *finds* it — `commitModel` keeps an existing record with the same
 * id rather than replacing it — so the catalog's name and context window survive the commit and the
 * machine in `wizard-steps.ts` stays untouched (task 5.2).
 *
 * ## Why the file listing is resolved and not assumed
 *
 * A repo's filenames are its own: quantization spelling, shard layout, and which quant even exists vary
 * per repo. Constructing `${model}-${quant}.gguf` would be a download that 404s for a caller who has
 * been told it will work. `pickCatalogFile` chooses from what the Hub actually lists, and reports
 * nothing rather than something wrong when no single file is eligible.
 *
 * The listing is fetched on the first press unless `eager` is set. One press, one request — the model
 * step renders three of these and pre-fetching all three would spend three Hub round trips to render a
 * size the curated `detail` line already approximates. The hardware step sets `eager`, because there
 * the fit badge is the point of the card (UR3.7) and `fit` only exists in the listing.
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { Check, Download, Loader2, X } from "lucide-react";

import { Button } from "@/components/ui/button";
import {
  cancelDownload,
  describeCatalogError,
  describeFit,
  downloadActionLabel,
  downloadIdFor,
  formatBytes,
  formatEta,
  isCatalogError,
  isRetryable,
  repoFiles,
  resumeDownload,
  startDownload,
  subscribeDownloadProgress,
  type CatalogError,
  type CatalogFile,
  type DownloadProgress,
} from "@/lib/model-catalog";
import { contextWindowFor, localModelFromDownload } from "@/lib/model-catalog-register";
import {
  DEFAULT_CONTEXT_WINDOW,
  loadLocalModels,
  saveLocalModels,
  type LocalModel,
} from "@/lib/local-models";
import { pickCatalogFile } from "./wizard-steps";

/** States a download can still be moved out of by the user, and which control that is. */
const CANCELLABLE = new Set(["queued", "downloading", "verifying"]);
const RESUMABLE = new Set(["paused", "cancelled", "error"]);

export interface CatalogDownloadProps {
  repoId: string;
  /** The recommended quantization. `pickCatalogFile` prefers it and falls back when it is absent. */
  quant: string;
  /** The model's name, as the step already calls it. */
  label: string;
  /** The curated one-line description, when there is one. */
  detail?: string;
  /** Resolve the file listing on mount, so the fit badge can be shown before any press (UR3.7). */
  eager?: boolean;
  /** Called once, when the finished file has been registered. */
  onRegistered: (model: LocalModel) => void;
}

export function CatalogDownload({
  repoId,
  quant,
  label,
  detail,
  eager = false,
  onRegistered,
}: CatalogDownloadProps) {
  const [file, setFile] = useState<CatalogFile | null>(null);
  /** The listing came back — which is what makes "no eligible file" distinguishable from "not asked". */
  const [resolved, setResolved] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<CatalogError | null>(null);
  const [progress, setProgress] = useState<DownloadProgress | null>(null);
  const [registered, setRegistered] = useState<LocalModel | null>(null);
  /**
   * The download this card is watching.
   *
   * A ref, not state: the progress listener is opened once on mount and must read the *current* id
   * without being torn down and reopened for it — a resubscribe drops every event emitted in between,
   * and one of those is the terminal `complete` this card registers from.
   */
  const watching = useRef<string | null>(null);

  const resolve = useCallback(async (): Promise<CatalogFile | null> => {
    setBusy(true);
    setError(null);
    try {
      const picked = pickCatalogFile(await repoFiles(repoId), quant);
      setFile(picked);
      return picked;
    } catch (cause) {
      setError(isCatalogError(cause) ? cause : { kind: "unexpected", detail: String(cause) });
      return null;
    } finally {
      setResolved(true);
      setBusy(false);
    }
  }, [repoId, quant]);

  useEffect(() => {
    if (eager) void resolve();
  }, [eager, resolve]);

  useEffect(() => {
    let dispose: (() => void) | null = null;
    let live = true;
    void subscribeDownloadProgress((event) => {
      if (event.download_id !== watching.current) return;
      setProgress(event);
    }).then((unsubscribe) => {
      if (live) dispose = unsubscribe;
      // Resolved after unmount: unsubscribe rather than leak, the way `Models.tsx` does.
      else unsubscribe();
    });
    return () => {
      live = false;
      dispose?.();
    };
  }, []);

  // R4.1's registration, from the terminal event. Guarded on `registered` rather than on the state
  // alone: `complete` is re-emitted for a download that was already finished on disk.
  useEffect(() => {
    if (progress === null || progress.state !== "complete" || registered !== null) return;
    const model = localModelFromDownload(progress);
    const existing = loadLocalModels();
    if (!existing.some((entry) => entry.id === model.id)) {
      saveLocalModels([...existing, model]);
    }
    setRegistered(model);
    onRegistered(model);
    // R4.3, after the fact: the model is usable without it, and a Hub that rate-limits this lookup must
    // not strand a file the user already has.
    void contextWindowFor(progress.repo_id).then((n_ctx) => {
      if (n_ctx === DEFAULT_CONTEXT_WINDOW) return;
      saveLocalModels(
        loadLocalModels().map((entry) => (entry.id === model.id ? { ...entry, n_ctx } : entry)),
      );
    });
  }, [progress, registered, onRegistered]);

  const begin = useCallback(async () => {
    const picked = file ?? (await resolve());
    if (picked === null) return;
    // Set before the call, which is what `downloadIdFor` exists for: the first progress event can
    // arrive before the start promise resolves, and a card that learned its id from the return value
    // alone would miss it.
    watching.current = downloadIdFor(repoId, picked.filename);
    setBusy(true);
    setError(null);
    try {
      watching.current = await startDownload(repoId, picked.filename, picked.size_bytes);
    } catch (cause) {
      setError(isCatalogError(cause) ? cause : { kind: "unexpected", detail: String(cause) });
    } finally {
      setBusy(false);
    }
  }, [file, repoId, resolve]);

  const resume = useCallback(async () => {
    if (file === null) return;
    setError(null);
    try {
      watching.current = await resumeDownload(repoId, file.filename);
    } catch (cause) {
      setError(isCatalogError(cause) ? cause : { kind: "unexpected", detail: String(cause) });
    }
  }, [file, repoId]);

  const fit = describeFit(file?.fit ?? null);
  const size = file === null ? null : formatBytes(file.size_bytes);
  const active = progress !== null && progress.state !== "complete";

  return (
    <div
      className="rounded-[var(--zoc-radius-card)] border border-border bg-card/60 p-2.5"
      data-zoc-first-run-download={repoId}
    >
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0">
          <div
            className="truncate font-medium"
            style={{ fontSize: "var(--zoc-text-meta)" }}
            data-zoc-download-label=""
          >
            {label}
          </div>
          {detail === undefined ? null : (
            <p className="text-muted-foreground" style={{ fontSize: "var(--zoc-text-label)" }}>
              {detail}
            </p>
          )}
          {fit === null ? null : (
            <p
              data-zoc-download-fit=""
              style={{
                fontSize: "var(--zoc-text-label)",
                color:
                  fit.tone === "success"
                    ? "var(--zoc-success)"
                    : fit.tone === "warning"
                      ? "var(--zoc-ember)"
                      : "var(--zoc-error)",
              }}
            >
              {fit.label}
              {size === null ? "" : ` · ${size}`}
            </p>
          )}
        </div>

        {registered !== null ? (
          <span
            className="flex shrink-0 items-center gap-1 text-[color:var(--zoc-success)]"
            style={{ fontSize: "var(--zoc-text-label)" }}
            data-zoc-download-added=""
          >
            <Check className="h-3.5 w-3.5" /> Added
          </span>
        ) : active ? (
          CANCELLABLE.has(progress.state) ? (
            <Button
              type="button"
              size="sm"
              variant="secondary"
              className="shrink-0"
              onClick={() => void cancelDownload(progress.download_id)}
            >
              <X className="mr-1 h-3.5 w-3.5" /> Cancel
            </Button>
          ) : RESUMABLE.has(progress.state) ? (
            <Button
              type="button"
              size="sm"
              variant="secondary"
              className="shrink-0"
              onClick={() => void resume()}
            >
              Resume
            </Button>
          ) : null
        ) : (
          <Button
            type="button"
            size="sm"
            variant="secondary"
            className="shrink-0"
            disabled={busy || (resolved && file === null)}
            onClick={() => void begin()}
          >
            {busy ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
            ) : (
              <>
                <Download className="mr-1 h-3.5 w-3.5" />
                {/* The magnitude belongs in the label once it is known (UR6.8), built by the one
                    helper Settings → Models also calls, so both surfaces name the same download
                    the same way (UR6.9, task 8.6). */}
                {downloadActionLabel(file?.size_bytes ?? null)}
              </>
            )}
          </Button>
        )}
      </div>

      {active ? <ProgressLine progress={progress} /> : null}

      {error === null ? null : (
        <p
          className="mt-1 text-destructive"
          style={{ fontSize: "var(--zoc-text-label)" }}
          data-zoc-download-error=""
        >
          {describeCatalogError(error)}
          {isRetryable(error) ? (
            <button
              type="button"
              className="ml-1 underline"
              onClick={() => void (file === null ? resolve() : begin())}
            >
              Try again
            </button>
          ) : null}
        </p>
      )}

      {resolved && file === null && error === null ? (
        <p
          className="mt-1 text-muted-foreground"
          style={{ fontSize: "var(--zoc-text-label)" }}
          data-zoc-download-unavailable=""
        >
          Nothing in this repository downloads as a single file. Browse the full catalog in Settings
          → Models.
        </p>
      ) : null}
    </div>
  );
}

/** Bytes, rate and ETA under the bar, in the shape Settings → Models already draws (R3.2). */
function ProgressLine({ progress }: { progress: DownloadProgress }) {
  const pct =
    progress.bytes_total > 0
      ? Math.min(100, (progress.bytes_downloaded / progress.bytes_total) * 100)
      : 0;
  const failed = progress.state === "error";

  return (
    <div className="mt-1.5 space-y-0.5">
      <div
        className="h-1 overflow-hidden rounded-full bg-muted"
        role="progressbar"
        aria-valuenow={Math.round(pct)}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-label={`${progress.filename} download progress`}
      >
        <div
          className={`h-full transition-[width] ${failed ? "bg-destructive" : "bg-primary"}`}
          style={{ width: `${String(pct)}%` }}
        />
      </div>
      <div
        className="flex flex-wrap gap-2 text-muted-foreground"
        style={{ fontSize: "var(--zoc-text-label)" }}
        data-zoc-download-figures=""
      >
        <span className="uppercase tracking-wider">{progress.state}</span>
        {progress.bytes_total > 0 ? (
          <span>
            {formatBytes(progress.bytes_downloaded)} / {formatBytes(progress.bytes_total)}
          </span>
        ) : null}
        {progress.state === "downloading" && progress.bytes_per_sec > 0 ? (
          <>
            <span>{formatBytes(progress.bytes_per_sec)}/s</span>
            <span>{formatEta(progress.eta_seconds)} left</span>
          </>
        ) : null}
        {progress.error === null ? null : (
          <span className="text-destructive">{progress.error}</span>
        )}
      </div>
    </div>
  );
}
