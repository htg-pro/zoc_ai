/**
 * Model_Catalog — search, inspect, download (doc/requirements.md R1–R6).
 *
 * The second tab inside Settings → Models, not a settings page of its own
 * (design §8): "what can I run" stays one screen. Downloaded models register
 * through the **existing** `addLocalModel` handler and render in the existing
 * `LocalModelsCard` list, so there is no "catalog models" list to keep in step
 * with the manual one (R4.1, R4.2).
 *
 * ## Where the state lives, and why it is not in a store
 *
 * Search results, the expanded repo, and the download rows are component state.
 * They are all *view* state for one panel and nothing outside this file reads
 * them; the only thing that must outlive the panel is the registered
 * `LocalModel`, which goes through `onAdd` into the same store a hand-browsed
 * model does. A slice in `store.ts` would be a second place to look for the
 * same answer.
 *
 * The one subscription that has to survive a tab switch is the progress
 * listener, because a download continues while the user is elsewhere in
 * Settings. It is opened by the parent (`Models.tsx`) rather than here for
 * exactly that reason — see the comment on `ModelsSection`'s effect.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  Check,
  ChevronRight,
  Download,
  HardDrive,
  Loader2,
  Lock,
  Play,
  RefreshCw,
  Search,
  Trash2,
  X,
} from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { toast } from "@/components/ui/toast";
import {
  cancelDownload,
  deleteWeights,
  describeCatalogError,
  describeFit,
  discardPaused,
  diskUsage,
  downloadActionLabel,
  downloadIdFor,
  formatBytes,
  formatEta,
  isCatalogError,
  isRetryable,
  listPaused,
  repoFiles,
  resumeDownload,
  searchCatalog,
  startDownload,
  type CatalogError,
  type CatalogFile,
  type CatalogSearchResult,
  type DownloadProgress,
  type PausedDownload,
} from "@/lib/model-catalog";
import type { LocalModel } from "@/lib/local-models";

/** R1.2 — the debounce the requirement names. */
const SEARCH_DEBOUNCE_MS = 400;

export interface ModelCatalogProps {
  /** Live download rows, keyed by `download_id`. Owned by `Models.tsx`. */
  downloads: Map<string, DownloadProgress>;
  /** The existing add-a-model handler (R4.1). No new registration path. */
  onRegister: (progress: DownloadProgress) => void;
  /** Already-registered models, so a downloaded row can say "added". */
  models: LocalModel[];
  /** Path of the model llama-server currently holds open, if any (R6.3). */
  loadedModelPath: string | null;
  /** Forget a model from the list — the existing removal path in `Models.tsx`. */
  onForget: (id: string) => void;
}

export function ModelCatalog({
  downloads,
  onRegister,
  models,
  loadedModelPath,
  onForget,
}: ModelCatalogProps) {
  const [query, setQuery] = useState("");
  const [results, setResults] = useState<CatalogSearchResult[] | null>(null);
  const [searching, setSearching] = useState(false);
  const [error, setError] = useState<CatalogError | null>(null);
  const [expanded, setExpanded] = useState<string | null>(null);
  const [paused, setPaused] = useState<PausedDownload[]>([]);
  const [usedBytes, setUsedBytes] = useState(0);

  // R1.2 — debounced, and the *latest* response wins. Without the generation
  // counter a slow "qwen" landing after a fast "qwen coder" would repaint the
  // panel with results for a query the user has already moved past.
  const generation = useRef(0);

  const runSearch = useCallback(async (q: string) => {
    const mine = ++generation.current;
    setSearching(true);
    setError(null);
    try {
      const found = await searchCatalog(q);
      if (mine === generation.current) setResults(found);
    } catch (err) {
      if (mine !== generation.current) return;
      setError(isCatalogError(err) ? err : { kind: "unexpected", detail: String(err) });
      // The previous list is left standing rather than cleared: R1.4 asks that a
      // failed search not blank the panel, and an inline error above stale
      // results is more useful than an empty one.
    } finally {
      if (mine === generation.current) setSearching(false);
    }
  }, []);

  // R1.1 — trending list before any query, then R1.2's debounced search. One
  // effect for both, because an empty query *is* the trending request as far as
  // the Rust side is concerned.
  useEffect(() => {
    const timer = setTimeout(() => void runSearch(query), query ? SEARCH_DEBOUNCE_MS : 0);
    return () => clearTimeout(timer);
  }, [query, runSearch]);

  // R5.2 / R6.1 — scanned when this panel mounts, which is what R8.1 means by
  // "no background polling": nothing here runs until the user is looking at it.
  const refreshLocal = useCallback(async () => {
    const [rows, bytes] = await Promise.all([listPaused(), diskUsage()]);
    setPaused(rows);
    setUsedBytes(bytes);
  }, []);

  useEffect(() => {
    void refreshLocal();
  }, [refreshLocal]);

  // A finished or discarded download changes both the paused list and the disk
  // total, and neither is worth polling for.
  const terminalCount = useMemo(
    () =>
      Array.from(downloads.values()).filter((d) =>
        ["complete", "cancelled", "error"].includes(d.state),
      ).length,
    [downloads],
  );
  useEffect(() => {
    void refreshLocal();
  }, [terminalCount, refreshLocal]);

  const registeredPaths = useMemo(() => new Set(models.map((m) => m.path)), [models]);

  const activeDownloads = useMemo(
    () => Array.from(downloads.values()).filter((d) => d.state !== "complete"),
    [downloads],
  );

  return (
    <div className="space-y-3">
      <div className="flex items-center gap-1.5">
        <div className="relative flex-1">
          <Search className="pointer-events-none absolute left-2 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground" />
          <Input
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Search Hugging Face for GGUF models…"
            className="h-8 pl-7 text-xs"
            aria-label="Search the model catalog"
          />
        </div>
        {searching && <Loader2 className="h-3.5 w-3.5 animate-spin text-muted-foreground" />}
      </div>

      {error && (
        <InlineError
          error={error}
          onRetry={isRetryable(error) ? () => void runSearch(query) : null}
        />
      )}

      {activeDownloads.length > 0 && (
        <Section title="Downloading">
          {activeDownloads.map((d) => (
            <DownloadRow key={d.download_id} progress={d} />
          ))}
        </Section>
      )}

      {paused.length > 0 && (
        <Section title="Paused">
          {paused.map((p) => (
            <PausedRow
              key={p.download_id}
              paused={p}
              // A paused row whose download has been restarted is already shown
              // in the Downloading section above; hiding the duplicate keeps one
              // row per file.
              hidden={downloads.has(p.download_id)}
              onResume={async () => {
                try {
                  await resumeDownload(p.repo_id, p.filename);
                } catch (err) {
                  toast.error(
                    isCatalogError(err) ? describeCatalogError(err) : "Could not resume download.",
                  );
                }
              }}
              onDiscard={async () => {
                await discardPaused(p.repo_id, p.filename);
                await refreshLocal();
              }}
            />
          ))}
        </Section>
      )}

      <SearchResults
        results={results}
        searching={searching}
        expanded={expanded}
        onExpand={(repoId) => setExpanded((prev) => (prev === repoId ? null : repoId))}
        downloads={downloads}
        registeredPaths={registeredPaths}
        onRegister={onRegister}
      />

      <DiskUsage
        usedBytes={usedBytes}
        models={models}
        loadedModelPath={loadedModelPath}
        onDeleted={async (model) => {
          onForget(model.id);
          await refreshLocal();
        }}
      />
    </div>
  );
}

// ── Search results & repo detail (R1, R2) ─────────────────────────────────

function SearchResults({
  results,
  searching,
  expanded,
  onExpand,
  downloads,
  registeredPaths,
  onRegister,
}: {
  results: CatalogSearchResult[] | null;
  searching: boolean;
  expanded: string | null;
  onExpand: (repoId: string) => void;
  downloads: Map<string, DownloadProgress>;
  registeredPaths: Set<string>;
  onRegister: (p: DownloadProgress) => void;
}) {
  if (results === null) {
    return searching ? null : <Empty>Loading the catalog…</Empty>;
  }
  // R1.3 — an explicit state, never a blank panel.
  if (results.length === 0) {
    return <Empty>No GGUF repositories matched that search.</Empty>;
  }

  return (
    <ul className="space-y-1.5">
      {results.map((r) => (
        <li key={r.repo_id} className="rounded-md border border-border bg-card/40">
          <button
            type="button"
            className="flex w-full items-center gap-2 px-2.5 py-1.5 text-left"
            onClick={() => onExpand(r.repo_id)}
            aria-expanded={expanded === r.repo_id}
          >
            <ChevronRight
              className={`h-3.5 w-3.5 shrink-0 text-muted-foreground transition-transform ${
                expanded === r.repo_id ? "rotate-90" : ""
              }`}
            />
            <div className="min-w-0 flex-1">
              <div className="flex items-center gap-1.5">
                <span className="truncate text-xs font-medium">{r.repo_id}</span>
                {r.gated && (
                  <Badge variant="secondary" className="shrink-0 gap-1 text-[9px]">
                    <Lock className="h-2.5 w-2.5" /> Gated
                  </Badge>
                )}
              </div>
              {/* R1.6 — the four facts, at LocalModelsCard's density. */}
              <div className="mt-0.5 flex gap-2 text-[10px] text-muted-foreground">
                <span>{formatCount(r.downloads)} downloads</span>
                <span>{formatCount(r.likes)} likes</span>
                {r.last_modified && <span>updated {formatDate(r.last_modified)}</span>}
              </div>
            </div>
          </button>

          {expanded === r.repo_id && (
            <RepoFiles
              repo={r}
              downloads={downloads}
              registeredPaths={registeredPaths}
              onRegister={onRegister}
            />
          )}
        </li>
      ))}
    </ul>
  );
}

function RepoFiles({
  repo,
  downloads,
  registeredPaths,
  onRegister,
}: {
  repo: CatalogSearchResult;
  downloads: Map<string, DownloadProgress>;
  registeredPaths: Set<string>;
  onRegister: (p: DownloadProgress) => void;
}) {
  const [files, setFiles] = useState<CatalogFile[] | null>(null);
  const [error, setError] = useState<CatalogError | null>(null);

  const load = useCallback(async () => {
    setError(null);
    try {
      setFiles(await repoFiles(repo.repo_id));
    } catch (err) {
      setError(isCatalogError(err) ? err : { kind: "unexpected", detail: String(err) });
    }
  }, [repo.repo_id]);

  useEffect(() => {
    void load();
  }, [load]);

  if (error) {
    return (
      <div className="border-t border-border px-2.5 py-2">
        <InlineError error={error} onRetry={isRetryable(error) ? () => void load() : null} />
      </div>
    );
  }
  if (files === null) {
    return (
      <div className="flex items-center gap-1.5 border-t border-border px-2.5 py-2 text-[11px] text-muted-foreground">
        <Loader2 className="h-3 w-3 animate-spin" /> Reading available quantizations…
      </div>
    );
  }
  if (files.length === 0) {
    return (
      <div className="border-t border-border px-2.5 py-2 text-[11px] text-muted-foreground">
        This repository has no .gguf files.
      </div>
    );
  }

  return (
    <ul className="space-y-1 border-t border-border p-1.5">
      {files.map((f) => (
        <QuantRow
          key={f.filename}
          repo={repo}
          file={f}
          progress={downloads.get(downloadIdFor(repo.repo_id, f.filename)) ?? null}
          registeredPaths={registeredPaths}
          onRegister={onRegister}
        />
      ))}
    </ul>
  );
}

function QuantRow({
  repo,
  file,
  progress,
  registeredPaths,
  onRegister,
}: {
  repo: CatalogSearchResult;
  file: CatalogFile;
  progress: DownloadProgress | null;
  registeredPaths: Set<string>;
  onRegister: (p: DownloadProgress) => void;
}) {
  const [starting, setStarting] = useState(false);
  const fit = describeFit(file.fit);
  const done = progress?.state === "complete";
  const registered = progress ? registeredPaths.has(progress.path) : false;

  // R4.1 — registration is driven by the terminal `complete` event, and fires
  // once. `registered` is derived from the store rather than a local flag, so a
  // re-render (or a remount when the user collapses and re-expands the repo)
  // cannot register the same model twice.
  useEffect(() => {
    if (done && progress && !registered) onRegister(progress);
  }, [done, progress, registered, onRegister]);

  const start = async () => {
    setStarting(true);
    try {
      await startDownload(repo.repo_id, file.filename, file.size_bytes);
    } catch (err) {
      toast.error(isCatalogError(err) ? describeCatalogError(err) : "Could not start download.");
    } finally {
      setStarting(false);
    }
  };

  return (
    <li className="flex items-center gap-2 rounded px-1.5 py-1">
      <div className="min-w-0 flex-1">
        <div className="flex items-center gap-1.5">
          <span className="truncate font-mono text-[11px]">{file.quant ?? file.filename}</span>
          <span className="shrink-0 text-[10px] text-muted-foreground">
            {formatBytes(file.size_bytes)}
          </span>
          {file.shard_count !== null && file.shard_count > 1 && (
            <span className="shrink-0 text-[10px] text-muted-foreground">
              {file.shard_count} parts
            </span>
          )}
          {/* R2.5 — no badge at all when the machine could not be measured. */}
          {fit && (
            <Badge
              variant={
                fit.tone === "success"
                  ? "success"
                  : fit.tone === "warning"
                    ? "secondary"
                    : "destructive"
              }
              className="shrink-0 text-[9px]"
              title="Estimated from file size, not a real load"
            >
              {fit.label}
            </Badge>
          )}
        </div>
        {progress && progress.state !== "complete" && <ProgressBar progress={progress} />}
      </div>

      {registered ? (
        <span className="flex shrink-0 items-center gap-1 text-[10px] text-emerald-400">
          <Check className="h-3 w-3" /> Added
        </span>
      ) : (
        <Button
          size="sm"
          variant="outline"
          className="h-6 shrink-0 px-2 text-[10px]"
          // R1.5 — a gated repo's download action is disabled, not merely
          // hidden: the row still has to explain *why* it cannot be downloaded.
          disabled={repo.gated || starting || progress !== null}
          title={
            repo.gated
              ? "Gated — sign-in required. Not supported in this version."
              : `Download ${file.filename}`
          }
          onClick={() => void start()}
        >
          {repo.gated ? (
            <>
              <Lock className="mr-1 h-3 w-3" /> Gated
            </>
          ) : progress ? (
            "Queued"
          ) : (
            <>
              {/* The size is in the label, not only in the row beside it — UR6.8 (task 8.5).
                  `downloadActionLabel` is the same builder first run's picks use, so one file
                  cannot be `Download` here and `Download · 4.9 GB` there (UR6.9). */}
              <Download className="mr-1 h-3 w-3" /> {downloadActionLabel(file.size_bytes)}
            </>
          )}
        </Button>
      )}
    </li>
  );
}

// ── Download rows (R3.1–R3.3) ─────────────────────────────────────────────

function DownloadRow({ progress }: { progress: DownloadProgress }) {
  return (
    <div className="flex items-center gap-2 rounded-md border border-border bg-card/40 px-2.5 py-1.5">
      <div className="min-w-0 flex-1">
        <div className="truncate font-mono text-[11px]">{progress.filename}</div>
        <ProgressBar progress={progress} />
      </div>
      {/* R3.3 — cancel is reachable from the row itself. */}
      {["queued", "downloading", "verifying"].includes(progress.state) && (
        <Button
          size="icon"
          variant="ghost"
          className="h-6 w-6 shrink-0 text-muted-foreground hover:text-destructive"
          aria-label={`Cancel ${progress.filename}`}
          onClick={() => void cancelDownload(progress.download_id)}
        >
          <X className="h-3.5 w-3.5" />
        </Button>
      )}
    </div>
  );
}

function ProgressBar({ progress }: { progress: DownloadProgress }) {
  const pct =
    progress.bytes_total > 0
      ? Math.min(100, (progress.bytes_downloaded / progress.bytes_total) * 100)
      : 0;
  const failed = progress.state === "error";

  return (
    <div className="mt-1 space-y-0.5">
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
          style={{ width: `${pct}%` }}
        />
      </div>
      <div className="flex gap-2 text-[10px] text-muted-foreground">
        <span className="uppercase tracking-wider">{progress.state}</span>
        {progress.bytes_total > 0 && (
          <span>
            {formatBytes(progress.bytes_downloaded)} / {formatBytes(progress.bytes_total)}
          </span>
        )}
        {progress.state === "downloading" && progress.bytes_per_sec > 0 && (
          <>
            <span>{formatBytes(progress.bytes_per_sec)}/s</span>
            <span>{formatEta(progress.eta_seconds)} left</span>
          </>
        )}
        {progress.error && <span className="text-destructive">{progress.error}</span>}
      </div>
    </div>
  );
}

function PausedRow({
  paused,
  hidden,
  onResume,
  onDiscard,
}: {
  paused: PausedDownload;
  hidden: boolean;
  onResume: () => Promise<void>;
  onDiscard: () => Promise<void>;
}) {
  if (hidden) return null;
  return (
    <div className="flex items-center gap-2 rounded-md border border-border bg-card/40 px-2.5 py-1.5">
      <div className="min-w-0 flex-1">
        <div className="truncate font-mono text-[11px]">{paused.filename}</div>
        <div className="text-[10px] text-muted-foreground">
          {formatBytes(paused.bytes_downloaded)}
          {/* No denominator when no sidecar recorded one — a byte count without
              a percentage is honest, an invented total is not. */}
          {paused.bytes_total > 0 && ` of ${formatBytes(paused.bytes_total)}`} downloaded
        </div>
      </div>
      <Button
        size="sm"
        variant="outline"
        className="h-6 shrink-0 px-2 text-[10px]"
        onClick={() => void onResume()}
      >
        <Play className="mr-1 h-3 w-3" /> Resume
      </Button>
      <Button
        size="icon"
        variant="ghost"
        className="h-6 w-6 shrink-0 text-muted-foreground hover:text-destructive"
        aria-label={`Discard ${paused.filename}`}
        onClick={() => void onDiscard()}
      >
        <Trash2 className="h-3.5 w-3.5" />
      </Button>
    </div>
  );
}

// ── Disk usage & deletion (R6) ────────────────────────────────────────────

function DiskUsage({
  usedBytes,
  models,
  loadedModelPath,
  onDeleted,
}: {
  usedBytes: number;
  models: LocalModel[];
  loadedModelPath: string | null;
  onDeleted: (model: LocalModel) => Promise<void>;
}) {
  // Only catalog-owned models get a *delete* action. A hand-browsed file living
  // elsewhere on disk is the user's, and today's flow correctly only forgets it
  // (R6.2) — the Rust side refuses those paths anyway, so this filter is about
  // not offering a button that cannot work.
  const owned = useMemo(() => models.filter((m) => m.path.includes(".zoc-studio")), [models]);

  return (
    <div className="space-y-1.5 rounded-md border border-dashed border-border px-2.5 py-2">
      <div className="flex items-center gap-1.5 text-[11px] text-muted-foreground">
        <HardDrive className="h-3 w-3" />
        {/* R6.1 — the total under ~/.zoc-studio/models, .part files included. */}
        Downloaded models use {formatBytes(usedBytes)} on disk.
      </div>
      {owned.map((m) => (
        <DeletableModel
          key={m.id}
          model={m}
          // R6.3 — a file llama-server holds open is not deletable.
          loaded={loadedModelPath === m.path}
          onDeleted={() => onDeleted(m)}
        />
      ))}
    </div>
  );
}

function DeletableModel({
  model,
  loaded,
  onDeleted,
}: {
  model: LocalModel;
  loaded: boolean;
  onDeleted: () => Promise<void>;
}) {
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);

  const remove = async () => {
    setBusy(true);
    try {
      const freed = await deleteWeights([model.path]);
      await onDeleted();
      toast.success(`Deleted ${model.name}`, { description: `${formatBytes(freed)} freed` });
    } catch (err) {
      toast.error(isCatalogError(err) ? describeCatalogError(err) : "Could not delete the file.");
    } finally {
      setBusy(false);
      setConfirming(false);
    }
  };

  return (
    <div className="flex items-center gap-2 text-[11px]">
      <span className="min-w-0 flex-1 truncate">{model.name}</span>
      {loaded ? (
        // R6.3 — points at the existing unload affordance rather than offering a
        // delete that would pull a file out from under a live llama-server.
        <span className="flex shrink-0 items-center gap-1 text-[10px] text-amber-400">
          <AlertTriangle className="h-3 w-3" /> Loaded — disconnect it first
        </span>
      ) : confirming ? (
        <>
          {/* R6.2 — deliberately different copy from the manual-browse flow's
              "forget this path": this file is the app's, and this really
              deletes it. */}
          <span className="shrink-0 text-[10px] text-destructive">
            Permanently delete this file from disk?
          </span>
          <Button
            size="sm"
            variant="destructive"
            className="h-6 shrink-0 px-2 text-[10px]"
            disabled={busy}
            onClick={() => void remove()}
          >
            {busy ? <Loader2 className="h-3 w-3 animate-spin" /> : "Delete"}
          </Button>
          <Button
            size="sm"
            variant="ghost"
            className="h-6 shrink-0 px-2 text-[10px]"
            onClick={() => setConfirming(false)}
          >
            Cancel
          </Button>
        </>
      ) : (
        <Button
          size="icon"
          variant="ghost"
          className="h-6 w-6 shrink-0 text-muted-foreground hover:text-destructive"
          aria-label={`Delete ${model.name} from disk`}
          onClick={() => setConfirming(true)}
        >
          <Trash2 className="h-3.5 w-3.5" />
        </Button>
      )}
    </div>
  );
}

// ── Small shared pieces ───────────────────────────────────────────────────

function InlineError({ error, onRetry }: { error: CatalogError; onRetry: (() => void) | null }) {
  return (
    <div
      role="alert"
      className="flex items-center gap-2 rounded-md border border-destructive/40 bg-destructive/10 px-2.5 py-1.5 text-[11px]"
    >
      <AlertTriangle className="h-3.5 w-3.5 shrink-0 text-destructive" />
      <span className="min-w-0 flex-1">{describeCatalogError(error)}</span>
      {/* R1.4 — a retry only where retrying can help. `gated` and `disabled` get
          no button, because pressing one would change nothing. */}
      {onRetry && (
        <Button
          size="sm"
          variant="outline"
          className="h-6 shrink-0 px-2 text-[10px]"
          onClick={onRetry}
        >
          <RefreshCw className="mr-1 h-3 w-3" /> Retry
        </Button>
      )}
    </div>
  );
}

function Section({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <div className="space-y-1.5">
      <div className="text-[10px] uppercase tracking-wider text-muted-foreground">{title}</div>
      {children}
    </div>
  );
}

function Empty({ children }: { children: React.ReactNode }) {
  return (
    <div className="rounded border border-dashed border-border px-2.5 py-3 text-center text-[11px] text-muted-foreground">
      {children}
    </div>
  );
}

/** `412233` → `412.2k`. Hub download counts run to the millions. */
function formatCount(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
  return String(n);
}

/** The date part of the Hub's ISO timestamp; the time is noise in a list row. */
function formatDate(iso: string): string {
  const parsed = new Date(iso);
  return Number.isNaN(parsed.getTime()) ? iso : parsed.toISOString().slice(0, 10);
}
