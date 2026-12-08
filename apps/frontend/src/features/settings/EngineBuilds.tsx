/**
 * Settings → Runtime's engine manager — 05-settings-pages.md §5.9, frame `png/24-settings-runtime.png`.
 *
 * §5.9's export draws LM Studio's runtime manager: a selected-runtime dropdown above a searchable list
 * of engines, each with a version, a size, a compatibility verdict and one button. This is that list,
 * against the only registry that exists — `ggml-org/llama.cpp`'s own releases, whose assets carry the
 * size and the SHA-256 Desktop_Core verifies.
 *
 * ## One row per backend, including the ones upstream does not ship here
 *
 * The list used to be one row per *published asset*, which quietly dropped the row a user comes here
 * looking for. There is no `ubuntu-cuda` asset in any llama.cpp release, so on Linux the CUDA row did
 * not exist — not "unavailable", absent, which reads as a page that forgot about CUDA. `engineRows`
 * pins the four backends the app names and marks each with what the probe read, so an AMD Linux machine
 * sees ROCm offered, Vulkan offered, CPU offered, and CUDA present-but-not-published-here.
 *
 * Compatibility is a reading, not a filter: the driver decides it (`nouveau` is not CUDA), an
 * incompatible row still says why, and an *installed* row survives "Compatible only" because it is on
 * this disk whether or not it can load.
 *
 * ## What the export has and this does not
 *
 * The frame draws an "Auto-update Runtime Extension Packs" toggle and a "Stable / Beta" update channel.
 * Neither has a producer here: llama.cpp publishes one binary line (`b<commit>`) and no channel beside
 * it, and there is no update feed to subscribe to — the list is one button press, because design §11
 * does not let a Settings page make an outbound request just because it was opened. An "Update" button
 * is real and is drawn: it is an installed build whose tag is older than the release just checked.
 */

import { Download, RefreshCw, Search, Trash2 } from "lucide-react";
import { useCallback, useEffect, useState } from "react";

import {
  Button,
  Pill,
  Section,
  Select,
  SettingRow,
  SettingsCard,
  WarnStrip,
  type BadgeTone,
} from "@/components/ui";
import { MISSING } from "@/lib/format-elapsed";
import { downloadActionLabel, formatBytes } from "@/lib/model-catalog";
import {
  engineInstall,
  engineInstallCancel,
  engineInventory,
  engineRegistryList,
  engineSelect,
  engineUninstall,
  onEngineInstallProgress,
  type EngineCatalog,
  type EngineInstallProgress,
  type EngineInventory,
  type HardwareProfile,
} from "@/lib/tauri-bridge";

import {
  engineRowAction,
  engineRows,
  filterEngineRows,
  isRunning,
  progressLine,
  recommendationGap,
  type EngineRow,
} from "./engine-labels";

/** The compatibility pill, which is the export's "Non Compatible" strip in the row's own words. */
const COMPAT: Readonly<Record<EngineRow["compatibility"], { tone: BadgeTone; label: string }>> = {
  compatible: { tone: "add", label: "compatible" },
  unknown: { tone: "neutral", label: "unchecked" },
  incompatible: { tone: "warn", label: "not compatible" },
};

export function EngineBuilds({ profile }: { profile: HardwareProfile | null }) {
  const [inventory, setInventory] = useState<EngineInventory | null>(null);
  const [catalog, setCatalog] = useState<EngineCatalog | null>(null);
  const [checking, setChecking] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [progress, setProgress] = useState<EngineInstallProgress | null>(null);
  /** The row with a command in flight, so two clicks cannot race one directory. */
  const [busy, setBusy] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const [compatibleOnly, setCompatibleOnly] = useState(true);

  const refresh = useCallback(async () => {
    const next = await engineInventory();
    setInventory(next);
    return next;
  }, []);

  useEffect(() => {
    let live = true;
    let stop: () => void = () => undefined;
    void refresh().then((next) => {
      // A window opened mid-install rejoins the row Desktop_Core is already publishing.
      if (live && next?.active) setProgress(next.active);
    });
    void onEngineInstallProgress((event) => {
      setProgress(event);
      // The inventory changed the moment an install completed; re-reading it is what turns the row
      // from "downloading" into "installed · next load".
      if (event.state === "complete") void refresh();
    }).then((unlisten) => {
      if (live) stop = unlisten;
      else unlisten();
    });
    return () => {
      live = false;
      stop();
    };
  }, [refresh]);

  const run = async (id: string, action: () => Promise<unknown>) => {
    setBusy(id);
    setError(null);
    try {
      await action();
      await refresh();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(null);
    }
  };
  const installed = inventory?.installed ?? [];
  const selected = inventory?.selected ?? null;
  /* A selection whose directory is gone. `resolve_server_binary_with` already falls back to the bundle
   * for this case, so the honest report is "missing", not "selected". */
  const selectionMissing = selected !== null && !installed.some((entry) => entry.id === selected);
  const rows = filterEngineRows(
    engineRows({ catalog, installed, profile, selected }),
    query,
    compatibleOnly,
  );

  return (
    <>
      <Section title="Runtime selections">
        <SettingsCard>
          <SettingRow
            title="GGUF"
            description={
              inventory === null
                ? "Engine installs are Desktop_Core's; this build is running outside the desktop shell."
                : "The llama.cpp build the next load spawns. Switching does not disturb a resident model — llamacpp_load resolves this on its next load."
            }
            control={
              <Select
                label="Engine for GGUF models"
                size="sm"
                disabled={inventory === null || busy !== null}
                value={selected ?? "bundled"}
                onValueChange={(next) => {
                  void run("selection", () => engineSelect(next === "bundled" ? null : next));
                }}
                options={[
                  { value: "bundled", label: "Bundled llama.cpp (CPU)" },
                  ...installed.map((entry) => ({
                    value: entry.id,
                    label: `${entry.build} · ${entry.backend}${entry.backend_variant === null ? "" : ` ${entry.backend_variant}`}`,
                  })),
                ]}
              />
            }
          />
        </SettingsCard>
        {selectionMissing ? (
          <WarnStrip
            message={`The selected engine (${selected ?? MISSING}) is no longer on disk, so the next load will use the bundled build.`}
          />
        ) : null}
      </Section>
      <Section
        title="Engines & frameworks"
        action={
          <Button
            size="sm"
            variant="secondary"
            icon={RefreshCw}
            disabled={checking || inventory === null}
            onClick={() => {
              setChecking(true);
              setError(null);
              engineRegistryList()
                .then(setCatalog)
                .catch((cause: unknown) => {
                  setError(cause instanceof Error ? cause.message : String(cause));
                })
                .finally(() => {
                  setChecking(false);
                });
            }}
          >
            {checking ? "Checking…" : catalog === null ? "Check llama.cpp releases" : "Check again"}
          </Button>
        }
      >
        <div className="flex items-center gap-2">
          <label className="relative flex min-w-0 flex-1 items-center">
            <Search aria-hidden className="pointer-events-none absolute left-2.5 size-3.5 text-text-3" />
            <span className="sr-only">Search engines</span>
            <input
              type="search"
              value={query}
              placeholder="Search…"
              onChange={(event) => {
                setQuery(event.target.value);
              }}
              className="h-7 w-full rounded-control border border-border bg-bg-2 pl-8 pr-2 font-ui text-[11.5px] text-text-1 placeholder:text-text-3 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-accent"
            />
          </label>
          <Select
            label="Compatibility filter"
            size="sm"
            value={compatibleOnly ? "compatible" : "all"}
            onValueChange={(next) => {
              setCompatibleOnly(next === "compatible");
            }}
            options={[
              { value: "compatible", label: "Compatible only" },
              { value: "all", label: "All types" },
            ]}
          />
        </div>
        <SettingsCard>
          {rows.length === 0 ? (
            <SettingRow
              title="Nothing matches"
              description={
                query.trim() === ""
                  ? "Every engine is filtered out. Switch the filter to All types to see the ones this machine cannot load."
                  : `No engine matches “${query.trim()}”.`
              }
              control={<span className="font-mono text-[11px] text-text-3">{MISSING}</span>}
            />
          ) : (
            rows.map((row) => (
              <EngineRowView
                key={row.key}
                row={row}
                platform={catalog === null ? null : `${catalog.os}-${catalog.arch}`}
                progress={progress}
                busy={busy}
                onInstall={() => {
                  if (row.build === null) return;
                  const build = row.build;
                  void run(row.key, () => engineInstall(build.build, build.asset));
                }}
                onRemove={() => {
                  const entry = row.installed;
                  if (entry === null) return;
                  void run(row.key, () => engineUninstall(entry.id));
                }}
              />
            ))
          )}
        </SettingsCard>
        {catalog === null ? (
          <span className="font-ui text-[10.5px] text-text-3">
            Sizes, versions and digests arrive with the release check — the one outbound request this
            page makes, which is why it waits for the button.
          </span>
        ) : null}
        {catalog !== null && !catalog.recommended_available ? (
          <WarnStrip message={recommendationGap(catalog)} />
        ) : null}
        {error === null ? null : <WarnStrip message={error} />}
      </Section>
    </>
  );
}
/**
 * One engine, in the five states `engineRowAction` distinguishes.
 *
 * They are five different things to tell a user, and none is inferable from another: it is on disk and
 * current; it is on disk and older than the release; it can be downloaded; upstream publishes nothing
 * for this platform; or the asset has no digest so Desktop_Core will refuse it. The export collapses the
 * last two into a greyed button, which is how "there is no Linux CUDA build" became indistinguishable
 * from "this download is broken".
 */
function EngineRowView({
  row,
  platform,
  progress,
  busy,
  onInstall,
  onRemove,
}: {
  row: EngineRow;
  platform: string | null;
  progress: EngineInstallProgress | null;
  busy: string | null;
  onInstall: () => void;
  onRemove: () => void;
}) {
  const action = engineRowAction(row);
  /* Progress is keyed by the *build* id (`b10632-vulkan-x64`) because that is what Desktop_Core
   * publishes and what the install directory is called — not by this row's key, which is a
   * backend+variant pair and outlives any one release. */
  const buildId = row.build?.id ?? null;
  const running = buildId !== null && isRunning(progress, buildId);
  const mine = buildId !== null && progress !== null && progress.id === buildId;
  const compat = COMPAT[row.compatibility];

  return (
    <SettingRow
      title={`${row.label} llama.cpp`}
      // Dimmed only once a release check has *said* nothing is published for this platform. Before the
      // check every row is "unknown, not empty", and greying the whole list out then reads as a page
      // that failed to load rather than one waiting for a button.
      disabled={action === "unpublished" && platform !== null}
      description={
        <span className="font-mono">
          {mine ? progressLine(progress) : describeRow(row, action, platform)}
        </span>
      }
      status={
        row.compatibility === "compatible" ? undefined : (
          <span className="font-ui text-[10.5px] text-text-3">{row.note}</span>
        )
      }
      control={
        <>
          {row.recommended ? (
            <Pill size="sm" tone="accent">
              recommended
            </Pill>
          ) : null}
          {row.compatibility === "compatible" ? null : (
            <Pill size="sm" tone={compat.tone}>
              {compat.label}
            </Pill>
          )}
          {row.selected ? (
            <Pill size="sm" tone="accent">
              next load
            </Pill>
          ) : action === "installed" ? (
            <Pill size="sm" tone="add">
              latest version
            </Pill>
          ) : null}
          {running ? (
            <Button
              size="sm"
              variant="secondary"
              onClick={() => {
                void engineInstallCancel();
              }}
            >
              Cancel
            </Button>
          ) : action === "download" || action === "update" ? (
            <Button
              size="sm"
              variant={row.recommended ? "primary" : "secondary"}
              icon={Download}
              disabled={busy !== null}
              onClick={onInstall}
            >
              {action === "update" ? "Update" : downloadActionLabel(row.build?.size_bytes ?? 0)}
            </Button>
          ) : action === "blocked" ? (
            <Button
              size="sm"
              variant="secondary"
              icon={Download}
              disabled
              title="GitHub published no SHA-256 for this asset, so its bytes cannot be checked."
            >
              Download
            </Button>
          ) : null}
          {row.installed === null ? null : (
            <Button
              size="sm"
              variant="ghost"
              icon={Trash2}
              disabled={busy !== null}
              title={`Delete ${row.installed.dir}`}
              onClick={onRemove}
            >
              Remove
            </Button>
          )}
        </>
      }
    />
  );
}

/**
 * The row's mono line: what it is, and the numbers behind the button beside it.
 *
 * `platform` is the catalog's own `os-arch` rather than a value derived here — the reason there is no
 * Linux CUDA build is upstream's build matrix, and naming the platform we asked about is what makes
 * that sentence checkable instead of a claim.
 */
function describeRow(
  row: EngineRow,
  action: ReturnType<typeof engineRowAction>,
  platform: string | null,
): string {
  const installed = row.installed;
  const build = row.build;
  switch (action) {
    case "update":
      return [
        `${installed?.build ?? MISSING} → ${build?.build ?? MISSING}`,
        build === null ? null : formatBytes(build.size_bytes),
        "sha256 checked before it is unpacked",
      ]
        .filter((part): part is string => part !== null)
        .join(" · ");
    case "installed":
      return [
        installed?.build ?? MISSING,
        formatBytes(installed?.size_bytes ?? 0),
        // The date only: a row that reads "2026-08-21T10:14:02.481Z" spends its width on precision
        // nobody asked for.
        `installed ${(installed?.installed_at ?? "").slice(0, 10)}`,
        installed?.dir ?? MISSING,
      ].join(" · ");
    case "download":
      return [
        formatBytes(build?.size_bytes ?? 0),
        build?.asset ?? MISSING,
        "sha256 checked before it is unpacked",
      ].join(" · ");
    case "blocked":
      return [
        formatBytes(build?.size_bytes ?? 0),
        build?.asset ?? MISSING,
        "no published SHA-256 — cannot be verified, so it will not be installed",
      ].join(" · ");
    case "unpublished":
      return platform === null
        ? `${row.label} builds are listed after a release check.`
        : `llama.cpp publishes no ${row.label} build for ${platform}.`;
  }
}
