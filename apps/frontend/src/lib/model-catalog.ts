/**
 * Model_Catalog client — typed `invoke()` wrappers over the Rust commands
 * (doc/requirements.md R1–R6, design §8).
 *
 * Mirrors `tauri-bridge.ts`'s shape rather than importing its private helpers:
 * one function per command, an `isTauri()`-equivalent guard, and types from the
 * generated `@zoc-studio/shared-types` package so the Pydantic source, the Rust
 * structs, and this file cannot drift.
 *
 * ## Two error conventions, on purpose
 *
 * The browse commands **throw** a {@link CatalogError}, and the local ones
 * (paused scan, disk usage) return a neutral empty value. That split is R1.4:
 * a failed search has to render a retry affordance, which means the caller must
 * see *why* it failed and whether retrying is meaningful — `null` cannot say
 * "rate limited, wait 30s" and cannot distinguish "gated" (never retry) from
 * "network" (retry now). A disk scan that finds nothing, by contrast, is
 * indistinguishable from a disk scan that failed as far as the UI is concerned:
 * both render no paused rows.
 *
 * `tauri-bridge.ts`'s `callOrNull` is therefore the wrong helper for the browse
 * half, which is why this module has its own `invoke`.
 */

import type {
  CatalogFile,
  CatalogSearchResult,
  DownloadProgress,
  PausedDownload,
} from "@zoc-studio/shared-types";

export type { CatalogFile, CatalogSearchResult, DownloadProgress, PausedDownload };

/** The event channel the Rust side emits progress on (design §5). */
export const PROGRESS_EVENT = "modelcatalog://download-progress";

/**
 * The id Rust mints for a download: `<owner>__<repo>/<filename>`.
 *
 * Mirrors `download_id` in `model_catalog.rs`, and exists so the one place the
 * renderer needs to look up a row *before* its first event arrives has a named
 * function rather than an inline template. The mapping is deliberately not
 * inverted anywhere — see {@link resumeDownload}.
 */
export function downloadIdFor(repoId: string, filename: string): string {
  return `${repoId.replaceAll("/", "__")}/${filename}`;
}

/**
 * Mirrors Rust `model_catalog::CatalogError` (R1.4, design §9).
 *
 * A tagged union rather than a string so the renderer can decide *whether to
 * offer a retry* without pattern-matching on prose. Two kinds must never show
 * one: `gated` (no auth token exists in v1) and `disabled` (retrying a setting
 * does not change it).
 */
export type CatalogError =
  | { kind: "network"; detail: string }
  | { kind: "rate-limited"; retry_after_secs: number | null }
  | { kind: "not-found"; repo_id: string }
  | { kind: "gated"; repo_id: string }
  | { kind: "unexpected"; detail: string }
  | { kind: "disabled" };

/** Is `value` an error the Rust side produced, as opposed to a thrown `Error`? */
export function isCatalogError(value: unknown): value is CatalogError {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as { kind?: unknown }).kind === "string"
  );
}

/**
 * Is retrying this failure meaningful? (R1.4)
 *
 * `gated` and `disabled` are states of the world, not transient faults — a
 * retry button next to either is a button that cannot work. Everything else is
 * worth another attempt, including `unexpected`: an unrecognised 5xx from the
 * Hub is exactly the case where trying again is the right move.
 */
export function isRetryable(error: CatalogError): boolean {
  return error.kind !== "gated" && error.kind !== "disabled";
}

/** Human-readable, safe to render verbatim. Carries no paths or identifiers. */
export function describeCatalogError(error: CatalogError): string {
  switch (error.kind) {
    case "network":
      return "Could not reach Hugging Face. Check your connection and try again.";
    case "rate-limited":
      return error.retry_after_secs === null
        ? "Hugging Face is rate-limiting requests. Try again shortly."
        : `Hugging Face is rate-limiting requests. Try again in ${error.retry_after_secs}s.`;
    case "not-found":
      return "That repository no longer exists, or is private.";
    case "gated":
      return "This repository requires signing in to Hugging Face, which this version does not support.";
    case "disabled":
      return "The model catalog is turned off in Settings.";
    case "unexpected":
      return "Hugging Face returned something unexpected. Try again.";
  }
}

// ── Transport ─────────────────────────────────────────────────────────────

type Invoke = <T>(cmd: string, args?: Record<string, unknown>) => Promise<T>;
type Listen = <T>(event: string, cb: (e: { payload: T }) => void) => Promise<() => void>;

interface Bindings {
  invoke: Invoke;
  listen: Listen;
}

let cached: Bindings | null | undefined;

async function bindings(): Promise<Bindings | null> {
  if (cached !== undefined) return cached;
  try {
    const core = await import("@tauri-apps/api/core");
    const event = await import("@tauri-apps/api/event");
    cached = {
      invoke: core.invoke as Invoke,
      listen: event.listen as unknown as Listen,
    };
  } catch {
    cached = null;
  }
  return cached;
}

/** Test-only reset, matching `tauri-bridge.ts`'s `__resetTauriBridge`. */
export function __resetModelCatalog(): void {
  cached = undefined;
}

/**
 * Invoke a catalog command, rethrowing the Rust error payload as-is.
 *
 * Outside the desktop shell this throws a synthetic `unexpected` rather than
 * returning empty results: a browser preview has no catalog, and rendering an
 * empty "no matches" list there would tell the user their search failed when
 * the feature simply is not present.
 */
async function invoke<T>(cmd: string, args?: Record<string, unknown>): Promise<T> {
  const b = await bindings();
  if (!b) {
    const err: CatalogError = {
      kind: "unexpected",
      detail: "The model catalog is only available in the desktop app.",
    };
    throw err;
  }
  return b.invoke<T>(cmd, args);
}

/** Invoke a local-only command, degrading to `fallback` on any failure. */
async function invokeOr<T>(cmd: string, fallback: T, args?: Record<string, unknown>): Promise<T> {
  const b = await bindings();
  if (!b) return fallback;
  try {
    return await b.invoke<T>(cmd, args);
  } catch {
    return fallback;
  }
}

// ── Browse (R1, R2) ───────────────────────────────────────────────────────

/**
 * Search the Hub for GGUF repos, or list trending ones when `query` is empty
 * (R1.1, R1.2).
 *
 * The empty query is passed through rather than short-circuited here: Rust
 * omits the `search=` parameter entirely for it, which is what makes the Hub
 * return R1.1's trending list instead of matching the empty string.
 */
export async function searchCatalog(query: string, limit = 25): Promise<CatalogSearchResult[]> {
  return invoke<CatalogSearchResult[]>("model_catalog_search", { query, limit });
}

/** List one repo's downloadable `.gguf` units, ascending by size (R2.1–R2.5). */
export async function repoFiles(repoId: string): Promise<CatalogFile[]> {
  return invoke<CatalogFile[]>("model_catalog_repo_files", { repoId });
}

/**
 * The repo's advertised context length, for pre-filling `n_ctx` (R4.3).
 *
 * `null` when the repo publishes none, which is the common case for GGUF-only
 * repos — the config lives inside the GGUF itself. The caller falls back to
 * `DEFAULT_CONTEXT_WINDOW`; see `model-catalog-register.ts`.
 */
export async function modelCatalogContextLength(repoId: string): Promise<number | null> {
  return invoke<number | null>("model_catalog_context_length", { repoId });
}

// ── Download (R3, R5) ─────────────────────────────────────────────────────

/**
 * Begin a download; resolves to its `download_id` once queued (R3.1).
 *
 * `sizeBytes` comes from the listing and seeds the progress bar's denominator
 * so the first frame is not a bar of unknown length. `Content-Length` overrides
 * it once headers arrive.
 */
export async function startDownload(
  repoId: string,
  filename: string,
  sizeBytes?: number,
): Promise<string> {
  return invoke<string>("model_catalog_download_start", {
    repoId,
    filename,
    sizeBytes: sizeBytes ?? null,
  });
}

/** Request cancellation (R3.3). The terminal event comes from the download task. */
export async function cancelDownload(downloadId: string): Promise<void> {
  await invokeOr<void>("model_catalog_download_cancel", undefined, { downloadId });
}

/**
 * Resume a paused download (R5.3).
 *
 * Takes the repo id and filename, not the `download_id`: the id is
 * `<owner>__<repo>/<filename>` and that mapping is not reversible when an owner
 * name itself contains `__`. The paused row already holds both values.
 */
export async function resumeDownload(repoId: string, filename: string): Promise<string> {
  return invoke<string>("model_catalog_download_resume", { repoId, filename });
}

/** Every `.part` on disk, listed as resumable (R5.2). */
export async function listPaused(): Promise<PausedDownload[]> {
  return invokeOr<PausedDownload[]>("model_catalog_list_paused", []);
}

/** Delete a `.part` and its sidecar together (R5.4). */
export async function discardPaused(repoId: string, filename: string): Promise<void> {
  await invokeOr<void>("model_catalog_discard_paused", undefined, { repoId, filename });
}

// ── Disk (R6) ─────────────────────────────────────────────────────────────

/** Total bytes under `~/.zoc-studio/models/`, `.part` files included (R6.1). */
export async function diskUsage(): Promise<number> {
  return invokeOr<number>("model_catalog_disk_usage", 0);
}

/**
 * Really delete downloaded weights, every shard of them (R6.2).
 *
 * Throws rather than degrading: this is the destructive path, and a caller that
 * has told the user "this will permanently delete the file" needs to know if it
 * did not happen. Rust refuses any path outside `~/.zoc-studio/models/`.
 */
export async function deleteWeights(paths: string[]): Promise<number> {
  return invoke<number>("model_catalog_delete_weights", { paths });
}

// ── Progress subscription (R3.1) ──────────────────────────────────────────

/**
 * Subscribe to download progress (design §8).
 *
 * One listener for every download, matching how the renderer already consumes
 * `llamacpp://status` — the payload carries its own `download_id`, so a caller
 * routes by that rather than opening a subscription per row.
 *
 * Returns a no-op unsubscribe outside the desktop shell, so a `useEffect`
 * cleanup needs no guard of its own.
 */
export async function subscribeDownloadProgress(
  cb: (progress: DownloadProgress) => void,
): Promise<() => void> {
  const b = await bindings();
  if (!b) return () => undefined;
  try {
    return await b.listen<DownloadProgress>(PROGRESS_EVENT, (e) => cb(e.payload));
  } catch {
    return () => undefined;
  }
}

// ── Formatting (shared by the catalog UI) ─────────────────────────────────

/**
 * Bytes as a short human string: `4.9 GB`, `512 MB`.
 *
 * Decimal units, not binary, because that is what the Hub's own file listings
 * show — a 4.92 GB file displayed as "4.58 GiB" beside Hugging Face's own
 * "4.92 GB" reads as a different file.
 */
export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  const units = ["B", "KB", "MB", "GB", "TB"];
  const exponent = Math.min(Math.floor(Math.log10(bytes) / 3), units.length - 1);
  const value = bytes / 1000 ** exponent;
  // One decimal below 100 and none above, so the width stays roughly stable in
  // a list: `4.9 GB`, `512 MB`, `1.2 TB`.
  return `${value < 100 ? value.toFixed(1) : Math.round(value)} ${units[exponent]}`;
}

/**
 * The download action's label, with the size it is about to fetch — ui-rebuild
 * UR6.8 (task 8.5).
 *
 * Here rather than in either caller, because both surfaces start the same
 * download: the catalog row in Settings → Models and first run's curated picks.
 * Two inline templates is how one of them comes to say `Download` and the other
 * `Download · 4.9 GB` for the same file (UR6.9).
 *
 * `null` when the listing has not resolved yet — a bare verb is correct then,
 * since inventing a size is worse than omitting one.
 */
export function downloadActionLabel(sizeBytes: number | null): string {
  if (sizeBytes === null || !Number.isFinite(sizeBytes) || sizeBytes <= 0) return "Download";
  return `Download · ${formatBytes(sizeBytes)}`;
}

/** Seconds as `4m 20s` / `45s` / `2h 5m`, or `—` when not computable. */
export function formatEta(seconds: number | null): string {
  if (seconds === null || !Number.isFinite(seconds) || seconds < 0) return "—";
  const total = Math.round(seconds);
  if (total < 60) return `${total}s`;
  if (total < 3600) return `${Math.floor(total / 60)}m ${total % 60}s`;
  return `${Math.floor(total / 3600)}h ${Math.floor((total % 3600) / 60)}m`;
}

/** The fit badge's label and tone (R2.4). `null` renders no badge (R2.5). */
export function describeFit(
  fit: string | null,
): { label: string; tone: "success" | "warning" | "danger" } | null {
  switch (fit) {
    case "fits":
      return { label: "Fits comfortably", tone: "success" };
    case "tight":
      return { label: "Will run, mostly CPU", tone: "warning" };
    case "exceeds":
      return { label: "Likely too large", tone: "danger" };
    default:
      // Includes `null` and any state a newer Rust build might add: an
      // unrecognised verdict renders nothing rather than a wrong badge.
      return null;
  }
}
