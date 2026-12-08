/**
 * Settings → Extensions — 05-settings-pages.md §5.20, frame `png/35-settings-plugins.png`.
 *
 * The design calls this page Plugins; the app calls the thing an **Extension** and
 * `__tests__/vocabulary.test.ts` enforces it. `screens/Overview.tsx` carries the argument, and the rail
 * slug (`extensions`) is the same decision.
 *
 * ## The row list is what is installed, not what the mockup installed
 *
 * The export draws python-pack, rust-pack, tailwind-helper and jira-bridge. Those are four names in a
 * picture; `lib/plugins.ts` is the real host, and a fresh machine has nothing installed — so the card
 * shows an empty state until something is. §5.20's own last paragraph is the reason the rest of the page
 * is worth building anyway: "A plugin row expands to list exactly what it contributes … that list is
 * the audit trail for what a plugin can do." `contributionStatuses` already produces exactly that,
 * including the honest cases — a contribution point nothing in the app reads says so rather than
 * counting toward a total.
 *
 * ## Policy rows point at their real owner
 *
 * The three policy switches govern the sandbox, and the sandbox's decisions already go through
 * `checkAction` — the permission config on Settings → Permissions. Duplicating them here would be the
 * second copy §5.8 forbids, so each row names where the live control is instead of offering a switch
 * that would have to agree with it.
 */

import { BadgeCheck, PackageOpen, Star } from "lucide-react";
import { useEffect, useRef, useState } from "react";

import {
  Button,
  EmptyState,
  Pill,
  Section,
  SettingRow,
  SettingsCard,
  Toggle,
} from "@/components/ui";
import {
  filterPlugins,
  manifestFromArtifact,
  MAX_PLUGIN_ARCHIVE_BYTES,
  parseRegistry,
  REGISTRY_URL,
  type RegistryPlugin,
} from "@/lib/plugin-registry";
import {
  contributionStatuses,
  getPluginPersistenceState,
  getPlugins,
  installPlugin,
  reloadSavedPlugins,
  retryPluginPersistence,
  setPluginEnabled,
  subscribePlugins,
  uninstallPlugin,
  type InstalledPlugin,
  type PluginPersistenceState,
} from "@/lib/plugins";
import type { PluginManifest } from "@/lib/plugin-manifest";

import { SettingsPage } from "../SettingsPage";

export function ExtensionsPage() {
  const { plugins, persistence } = useInstalledPlugins();
  const [query, setQuery] = useState("");
  const [expanded, setExpanded] = useState<string | null>(null);
  const [browsing, setBrowsing] = useState(false);

  const needle = query.trim().toLowerCase();
  const shown =
    needle.length === 0
      ? plugins
      : plugins.filter((plugin) =>
          `${plugin.manifest.name} ${plugin.manifest.id} ${plugin.manifest.description}`
            .toLowerCase()
            .includes(needle),
        );

  return (
    <SettingsPage title="Extensions">
      <div className="flex h-[34px] shrink-0 flex-row items-center gap-3">
        <input
          value={query}
          onChange={(event) => {
            setQuery(event.target.value);
          }}
          aria-label="Search installed extensions"
          placeholder="Search installed extensions…"
          className="h-[30px] w-[280px] rounded-control border border-border-2 bg-bg-3 px-2 font-ui text-[11.5px] text-text-1 outline-none placeholder:text-text-3 focus-visible:border-accent"
        />
        <div className="flex-1" />
        {/* The export's "Browse marketplace". The registry document ships with the app
            (`public/plugins.json`) and `lib/plugin-registry.ts` is its parser, so this opens a real
            catalogue — see the section below for why the rows do not install. */}
        <Button
          size="sm"
          variant={browsing ? "secondary" : "primary"}
          onClick={() => {
            setBrowsing((open) => !open);
          }}
        >
          {browsing ? "Hide marketplace" : "Browse marketplace"}
        </Button>
      </div>

      {browsing ? <Marketplace query={query} /> : null}

      {persistence.phase !== "ready" ? (
        <SettingsCard>
          <p role="alert" className="font-ui text-[11.5px] text-del">
            {persistence.reason}
          </p>
          <Button
            size="sm"
            variant="secondary"
            onClick={persistence.phase === "conflict" ? reloadSavedPlugins : retryPluginPersistence}
          >
            {persistence.phase === "conflict"
              ? "Discard unsaved changes and reload"
              : persistence.phase === "load_failed"
                ? "Retry loading extensions"
                : "Retry saving extensions"}
          </Button>
        </SettingsCard>
      ) : null}

      <LocalExtensionInstall persistence={persistence} />

      <Section title="Installed">
        <SettingsCard className={shown.length === 0 ? "px-0 py-0" : undefined}>
          {shown.length === 0 ? (
            <EmptyState
              icon={PackageOpen}
              title={
                plugins.length === 0 ? "No extensions installed" : "Nothing matches that search"
              }
              hint={
                plugins.length === 0
                  ? "Choose a local extension archive or manifest above. Installed extensions list their actual contributions here."
                  : "Clear the search to see everything installed."
              }
            />
          ) : (
            shown.map((plugin) => (
              <ExtensionRow
                key={plugin.manifest.id}
                plugin={plugin}
                changesBlocked={
                  persistence.phase === "load_failed" || persistence.phase === "conflict"
                }
                expanded={expanded === plugin.manifest.id}
                onToggleExpanded={() => {
                  setExpanded(expanded === plugin.manifest.id ? null : plugin.manifest.id);
                }}
              />
            ))
          )}
        </SettingsCard>
      </Section>

      <Section title="Extension policy">
        <SettingsCard>
          <SettingRow
            title="Allow extensions to register tools"
            description="New tools appear on the Tools page, disabled by default"
            disabled
            control={
              <Toggle
                checked={false}
                disabled
                title="Contributed tools are not a contribution point this build reads — see the audit list on each extension."
                aria-label="Allow extensions to register tools"
              />
            }
          />
          <SettingRow
            title="Allow extensions to read the workspace"
            description="Governed by the filesystem protections on Settings → Permissions."
            disabled
            control={
              <Toggle
                checked
                disabled
                title="One policy, one control: the sandbox asks checkAction, which reads Settings → Permissions."
                aria-label="Allow extensions to read the workspace"
              />
            }
          />
          <SettingRow
            title="Sandbox extension processes"
            description="No network and no writes outside the workspace. Always on."
            control={
              <Toggle
                checked
                disabled
                title="Extensions only ever run in a Web Worker with a message-passing API; there is no unsandboxed path to switch to."
                aria-label="Sandbox extension processes"
              />
            }
          />
          <SettingRow
            title="Update channel"
            description="Extensions install from a local folder or zip, so there is no channel to choose."
            disabled
            control={<span className="font-mono text-[11px] text-text-3">Stable</span>}
          />
        </SettingsCard>
      </Section>
    </SettingsPage>
  );
}

function ExtensionRow({
  plugin,
  changesBlocked,
  expanded,
  onToggleExpanded,
}: {
  plugin: InstalledPlugin;
  changesBlocked: boolean;
  expanded: boolean;
  onToggleExpanded: () => void;
}) {
  const contributions = expanded ? contributionStatuses(plugin.manifest.id) : [];

  return (
    <SettingRow
      title={plugin.manifest.name}
      description={plugin.manifest.description}
      status={
        plugin.errored ? (
          <p role="alert" className="font-mono text-[10.5px] text-del">
            {plugin.error ?? "This extension failed to activate."}
          </p>
        ) : null
      }
      control={(ids) => (
        <>
          <Pill size="sm">{`v${plugin.manifest.version}`}</Pill>
          <Button size="sm" variant="ghost" onClick={onToggleExpanded}>
            {expanded ? "Hide details" : "Details"}
          </Button>
          {expanded ? (
            <Button
              size="sm"
              variant="ghost"
              disabled={changesBlocked}
              onClick={() => uninstallPlugin(plugin.manifest.id)}
            >
              Remove extension
            </Button>
          ) : null}
          <Toggle
            checked={plugin.enabled}
            disabled={changesBlocked}
            onCheckedChange={(next) => {
              setPluginEnabled(plugin.manifest.id, next);
            }}
            aria-labelledby={ids.titleId}
          />
        </>
      )}
    >
      {expanded ? (
        <ul className="flex flex-col gap-1 rounded-card border border-border bg-bg-1 px-3 py-2">
          {contributions.length === 0 ? (
            <li className="font-ui text-[10.5px] text-text-3">
              This extension declares no contributions.
            </li>
          ) : (
            contributions.map((contribution) => (
              <li
                key={`${contribution.point}-${contribution.id}`}
                className="flex flex-row items-center gap-2"
              >
                <Pill size="sm" tone={contribution.active ? "add" : "neutral"}>
                  {contribution.point}
                </Pill>
                <span className="min-w-0 truncate font-mono text-[10.5px] text-text-1">
                  {contribution.label}
                </span>
                <span className="min-w-0 flex-1 truncate font-ui text-[10.5px] text-text-3">
                  {contribution.detail}
                </span>
              </li>
            ))
          )}
        </ul>
      ) : null}
    </SettingRow>
  );
}

function LocalExtensionInstall({ persistence }: { persistence: PluginPersistenceState }) {
  const input = useRef<HTMLInputElement>(null);
  const generation = useRef(0);
  const [reading, setReading] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [preview, setPreview] = useState<{
    manifest: PluginManifest;
    code?: string;
    name: string;
  } | null>(null);
  useEffect(
    () => () => {
      generation.current += 1;
    },
    [],
  );
  const blocked = persistence.phase === "load_failed" || persistence.phase === "conflict";

  async function readArchive(file: File): Promise<void> {
    const current = ++generation.current;
    setReading(true);
    setPreview(null);
    setFailure(null);
    setNotice(null);
    try {
      if (file.size > MAX_PLUGIN_ARCHIVE_BYTES)
        throw new Error("Extension archive exceeds the 10 MiB limit.");
      const parsed = await manifestFromArtifact(new Uint8Array(await file.arrayBuffer()));
      if (generation.current !== current) return;
      if (!parsed.manifest || parsed.errors.length > 0) throw new Error(parsed.errors.join(" "));
      setPreview({ manifest: parsed.manifest, code: parsed.code, name: file.name });
    } catch (error) {
      if (generation.current === current)
        setFailure(
          error instanceof Error ? error.message : "The extension archive could not be read.",
        );
    } finally {
      if (generation.current === current) setReading(false);
    }
  }

  return (
    <Section title="Install local extension">
      <SettingsCard>
        <p className="font-ui text-[11.5px] text-text-2">
          Choose a local ZIP archive or JSON manifest. Review the extension before installing its
          worker code.
        </p>
        <input
          ref={input}
          type="file"
          accept=".zip,.json"
          aria-label="Local extension archive"
          className="hidden"
          onChange={(event) => {
            const file = event.target.files?.[0];
            event.target.value = "";
            if (file) void readArchive(file);
          }}
        />
        <Button
          size="sm"
          variant="secondary"
          disabled={blocked || reading}
          onClick={() => input.current?.click()}
        >
          {reading ? "Reading extension…" : "Choose local extension"}
        </Button>
        {failure ? (
          <p role="alert" className="font-ui text-[11.5px] text-del">
            {failure}
          </p>
        ) : null}
        {notice ? (
          <p role="status" className="font-ui text-[11.5px] text-text-2">
            {notice}
          </p>
        ) : null}
        {preview ? (
          <div className="flex flex-col gap-2 rounded-card border border-border bg-bg-1 px-3 py-2">
            <p className="font-ui text-[11.5px] text-text-1">
              {preview.manifest.name} · v{preview.manifest.version} · {preview.name}
            </p>
            <p className="font-mono text-[10.5px] text-text-2">{preview.manifest.id}</p>
            <p className="font-ui text-[11.5px] text-text-2">{preview.manifest.description}</p>
            <p className="font-ui text-[11.5px] text-text-2">
              {preview.code
                ? "Includes worker code. Installing activates the extension; workspace actions remain permission checked."
                : "Manifest only. Commands require worker code and a registered handler to become available."}
            </p>
            <ul className="font-ui text-[11.5px] text-text-2">
              {Object.entries(preview.manifest.contributes).flatMap(([point, entries]) =>
                entries.map(
                  (entry: {
                    id?: string;
                    name?: string;
                    title?: string;
                    label?: string;
                    prefix?: string;
                  }) => (
                    <li key={`${point}:${entry.id ?? entry.prefix ?? entry.name}`}>
                      {point}:{" "}
                      {entry.title ?? entry.label ?? entry.name ?? entry.id ?? entry.prefix}
                    </li>
                  ),
                ),
              )}
            </ul>
            <div className="flex gap-2">
              <Button
                size="sm"
                disabled={blocked}
                onClick={() => {
                  const errors = installPlugin(preview.manifest, "zip", preview.code);
                  if (errors.length) {
                    setFailure(errors.join(" "));
                    return;
                  }
                  setNotice(`${preview.manifest.name} was installed and saved.`);
                  setPreview(null);
                  setFailure(null);
                }}
              >
                Install extension
              </Button>
              <Button size="sm" variant="ghost" onClick={() => setPreview(null)}>
                Cancel installation
              </Button>
            </div>
          </div>
        ) : null}
      </SettingsCard>
    </Section>
  );
}

/**
 * The registry catalogue — `lib/plugin-registry.ts` over the document the app ships.
 *
 * ## Why the rows do not install
 *
 * The registry can describe artifacts without a qualified consent-gated downloader. Its install
 * controls remain unavailable; the local archive flow validates and previews an explicitly chosen
 * file before worker activation.
 *
 * The document is fetched rather than imported so a machine can point at a different registry by
 * replacing one file, which is the only reason a registry is a document at all.
 */
function Marketplace({ query }: { query: string }) {
  const [rows, setRows] = useState<readonly RegistryPlugin[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let live = true;
    void fetch(REGISTRY_URL)
      .then(async (response) => {
        if (!response.ok) throw new Error(`the registry answered ${String(response.status)}`);
        return response.text();
      })
      .then((text) => {
        if (live) setRows(parseRegistry(text));
      })
      .catch((cause: unknown) => {
        if (live) setError(cause instanceof Error ? cause.message : String(cause));
      });
    return () => {
      live = false;
    };
  }, []);

  const shown = rows === null ? [] : filterPlugins([...rows], query);

  return (
    <Section title="Marketplace">
      <SettingsCard className={shown.length === 0 ? "px-0 py-0" : undefined}>
        {error !== null ? (
          <p role="alert" className="p-4 font-ui text-[11.5px] text-del">
            {`The registry could not be read — ${error}.`}
          </p>
        ) : rows === null ? (
          <p className="p-4 font-ui text-[11.5px] text-text-3">Reading the registry…</p>
        ) : shown.length === 0 ? (
          <EmptyState
            icon={PackageOpen}
            title={rows.length === 0 ? "The registry is empty" : "Nothing matches that search"}
            hint="The registry is a JSON document the app ships; replacing it points this list somewhere else."
          />
        ) : (
          shown.map((plugin) => (
            <SettingRow
              key={plugin.id}
              title={plugin.name}
              description={`${plugin.description} — ${plugin.author} · v${plugin.version}${plugin.tags.length === 0 ? "" : ` · ${plugin.tags.join(", ")}`}`}
              control={
                <span className="flex flex-row items-center gap-2">
                  {plugin.verified ? (
                    <Pill tone="accent">
                      <BadgeCheck size={11} strokeWidth={2} aria-hidden />
                      verified
                    </Pill>
                  ) : null}
                  <span
                    className="flex flex-row items-center gap-1 font-mono text-[10.5px] text-text-3"
                    title={`${String(plugin.stars)} stars`}
                  >
                    <Star size={11} strokeWidth={2} aria-hidden />
                    {plugin.stars}
                  </span>
                  <Button
                    size="sm"
                    variant="secondary"
                    disabled
                    title={
                      plugin.downloadUrl.length === 0
                        ? "This registry entry publishes no artifact, so there is nothing to download."
                        : "Marketplace downloads are unavailable in this build. Import a locally obtained extension archive above."
                    }
                  >
                    Install
                  </Button>
                </span>
              }
            />
          ))
        )}
      </SettingsCard>
    </Section>
  );
}

function useInstalledPlugins() {
  const [state, setState] = useState(() => ({
    plugins: [...getPlugins()],
    persistence: getPluginPersistenceState(),
  }));
  useEffect(
    () =>
      subscribePlugins(() =>
        setState({ plugins: [...getPlugins()], persistence: getPluginPersistenceState() }),
      ),
    [],
  );
  return state;
}
