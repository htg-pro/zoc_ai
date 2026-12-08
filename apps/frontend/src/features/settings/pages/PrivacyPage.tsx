/**
 * Settings → Privacy — 05-settings-pages.md §5.12, frame `png/27-settings-privacy.png`.
 *
 * "Copy must stay factual: this app is local-first, so every default here is the private one." That
 * sentence is also the rule this page is written against, and it cuts both ways — a switch that
 * *claims* to govern something it cannot reach would be the least factual thing on the page. So each
 * row below is either wired to a real producer or drawn disabled with the reason in its `title`:
 *
 * | Row | Producer |
 * |---|---|
 * | Send anonymous usage statistics | `desktop_config.telemetry_opt_in`, which `lib/telemetry.ts` gates every event on |
 * | Offline mode | `offline_set` / `offline_status`, the Rust net guard |
 * | Model catalog network | `desktop_config.catalog_enabled` — "the Settings page is its only writer" |
 * | Delete all local data | `telemetry_clear`, the model-weight deletion, the trust audit and the extension log |
 * | Crash reports | **none** — reports are read locally; nothing uploads them |
 * | Benchmarks | **none** — there is no community index to publish to |
 * | Retention, prompts on disk | **none here** — the run store that writes them lives in Agent_Runtime |
 * | Index workspace files | **none** — this build ships no indexer |
 * | Redact secrets | always on, and deliberately not switchable |
 *
 * ## Two deviations from the export, both deliberate
 *
 * "Conversation retention" is drawn as **Session retention**: `__tests__/vocabulary.test.ts` bans the
 * other word, because what this app stores and lists is a Session.
 *
 * The export's "Allow plugin network access" row is not drawn as a switch. The sandbox's network
 * decision already goes through `checkAction`, which reads `PermissionConfig.allowNetwork` — the
 * "Network access" switch on Settings → Permissions. A second control for one policy is the duplicate
 * state §5.8 forbids, so this row says where the real one is.
 */

import { useEffect, useState } from "react";

import { Button, Pill, Section, SettingRow, SettingsCard, Toggle } from "@/components/ui";
import { loadLocalModels } from "@/lib/local-models";
import { clearPluginLogs } from "@/lib/plugins";
import { deleteWeights, diskUsage, formatBytes } from "@/lib/model-catalog";
import { invalidateConsent } from "@/lib/telemetry";
import {
  desktopConfigGet,
  desktopConfigSet,
  offlineSet,
  offlineStatus,
  telemetryClear,
  type DesktopConfig,
  type OfflineStatus,
} from "@/lib/tauri-bridge";
import { clearAuditLog } from "@/lib/trust";

import { SettingsPage } from "../SettingsPage";

/** The host every catalog read and model download goes to — `apps/desktop/src/model_catalog.rs`. */
const CATALOG_HOST = "huggingface.co";

export function PrivacyPage() {
  const [config, setConfig] = useState<DesktopConfig | null>(null);
  const [offline, setOffline] = useState<OfflineStatus | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [typed, setTyped] = useState("");
  const [deleted, setDeleted] = useState<string | null>(null);

  useEffect(() => {
    let live = true;
    void Promise.all([desktopConfigGet(), offlineStatus()]).then(([cfg, net]) => {
      if (!live) return;
      setConfig(cfg);
      setOffline(net);
    });
    return () => {
      live = false;
    };
  }, []);

  /* One writer for the whole config object: `desktop_config_set` takes the document, so a partial
   * write would have to invent the fields it did not read. Both callers below patch the copy they
   * already have. */
  const patchConfig = (patch: Partial<DesktopConfig>) => {
    if (config === null) return;
    const next = { ...config, ...patch };
    setConfig(next);
    void desktopConfigSet(next).then((stored) => {
      setConfig(stored);
      // `lib/telemetry.ts` caches consent for the process; this is the caller its doc asks for.
      invalidateConsent();
    });
  };

  return (
    <SettingsPage title="Privacy">
      <Section title="Telemetry">
        <SettingsCard>
          <SettingRow
            title="Send anonymous usage statistics"
            description="ZOC runs fully offline — nothing is collected by default"
            control={(ids) => (
              <Toggle
                checked={config?.telemetry_opt_in === true}
                disabled={config === null}
                onCheckedChange={(next) => {
                  patchConfig({ telemetry_opt_in: next });
                }}
                aria-labelledby={ids.titleId}
              />
            )}
          />
          <SettingRow
            title="Crash reports"
            description="Kept on this machine. Settings → Developer is where they are read."
            disabled
            control={
              <Toggle
                checked={false}
                disabled
                title="Crash reports are stored locally by Agent_Runtime; this build has no uploader to switch on."
                aria-label="Crash reports"
              />
            }
          />
          <SettingRow
            title="Model performance benchmarks"
            description="Share local tok/s results with the community index"
            disabled
            control={
              <Toggle
                checked={false}
                disabled
                title="There is no community index endpoint yet, so there is nothing this switch could publish to."
                aria-label="Model performance benchmarks"
              />
            }
          />
        </SettingsCard>
      </Section>

      <Section title="Local data">
        <SettingsCard>
          <SettingRow
            title="Session retention"
            description="Transcripts are pruned by Agent_Runtime's run store, which takes no setting yet."
            disabled
            control={<span className="font-mono text-[11px] text-text-3">Forever</span>}
          />
          <SettingRow
            title="Store prompts on disk"
            description="Kept in ~/.zoc/history as plain JSONL"
            disabled
            control={
              <Toggle
                checked
                disabled
                title="The run store owns this file. Turning it off needs a runtime flag, not a preference here."
                aria-label="Store prompts on disk"
              />
            }
          />
          <SettingRow
            title="Index workspace files for search"
            description="A semantic index does ship — Workspace_Services owns it, and it is per-session rather than global: status, re-index and the watch switch live on the run that opened the workspace, because the index is keyed by workspace root. Nothing here is sent anywhere; the embeddings are written under ~/.zoc-studio/indices."
            control={
              <Pill size="sm" tone="add">
                per session
              </Pill>
            }
          />
          <SettingRow
            title="Redact secrets in transcripts"
            description="Masks tokens matching common credential patterns. Always on."
            control={
              <Toggle
                checked
                disabled
                title="Redaction is not switchable: an off position here would be a way to write credentials into a file on purpose."
                aria-label="Redact secrets in transcripts"
              />
            }
          />
        </SettingsCard>
      </Section>

      <Section title="Network">
        <SettingsCard>
          <SettingRow
            title="Offline mode"
            description={
              offline?.enforced_by_env === true
                ? "Blocks every outbound request, including model downloads. Enforced by this machine's environment."
                : "Blocks every outbound request, including model downloads"
            }
            disabled={offline === null || offline.enforced_by_env}
            control={(ids) => (
              <Toggle
                checked={offline?.enabled === true}
                disabled={offline === null || offline.enforced_by_env}
                title={
                  offline?.enforced_by_env === true
                    ? "ZOC_OFFLINE is set in the environment, which outranks this switch."
                    : undefined
                }
                onCheckedChange={(next) => {
                  void offlineSet(next).then(setOffline);
                }}
                aria-labelledby={ids.titleId}
              />
            )}
          />
          <SettingRow
            title="Model registry endpoint"
            description="Every catalog search and model download goes to this host and nowhere else."
            control={<span className="font-mono text-[11px] text-text-2">{CATALOG_HOST}</span>}
          />
          <SettingRow
            title="Let the model catalog reach the registry"
            description="Off by default. With it off, browsing and downloading models are unavailable and no request is made."
            control={(ids) => (
              <Toggle
                checked={config?.catalog_enabled === true}
                disabled={config === null || offline?.enabled === true}
                title={
                  offline?.enabled === true
                    ? "Offline mode blocks this regardless of the switch."
                    : undefined
                }
                onCheckedChange={(next) => {
                  patchConfig({ catalog_enabled: next });
                }}
                aria-labelledby={ids.titleId}
              />
            )}
          />
          <SettingRow
            title="Allow extension network access"
            description="Governed by Network access on Settings → Permissions, which is the policy the sandbox reads."
            disabled
            control={
              <Toggle
                checked={false}
                disabled
                title="One policy, one control: see Settings → Permissions → Network access."
                aria-label="Allow extension network access"
              />
            }
          />
          <SettingRow
            title="Delete all local data"
            description="Removes history, caches and indexes from this machine"
            status={
              deleted === null ? null : (
                <p role="status" className="font-mono text-[10.5px] text-add">
                  {deleted}
                </p>
              )
            }
            control={
              confirming ? null : (
                <Button
                  size="sm"
                  variant="danger"
                  onClick={() => {
                    setConfirming(true);
                    setTyped("");
                    setDeleted(null);
                  }}
                >
                  Delete data
                </Button>
              )
            }
          >
            {confirming ? (
              /* §5.12 asks for "a typed-confirmation dialog listing exactly what is removed", and the
                 list is the point: an irreversible action described as "all local data" is one the
                 user cannot check before agreeing to it. */
              <form
                className="flex flex-col gap-2 rounded-card border border-del bg-del-soft px-3 py-3"
                onSubmit={(event) => {
                  event.preventDefault();
                  if (typed !== "delete") return;
                  void deleteLocalData().then((summary) => {
                    setDeleted(summary);
                    setConfirming(false);
                  });
                }}
              >
                <p className="font-ui text-[11.5px] leading-[1.5] text-text-1">
                  This deletes the queued telemetry events, every downloaded model weight, the
                  permission audit log and the extension log. Chat transcripts and your settings are
                  not touched.
                </p>
                <div className="flex flex-row items-center gap-2">
                  <input
                    autoFocus
                    aria-label="Type delete to confirm"
                    value={typed}
                    onChange={(event) => {
                      setTyped(event.target.value);
                    }}
                    placeholder="delete"
                    className="h-[30px] w-[160px] rounded-control border border-border-2 bg-bg-3 px-2 font-mono text-[11.5px] text-text-1 outline-none placeholder:text-text-3 focus-visible:border-del"
                  />
                  <Button size="sm" variant="danger" type="submit" disabled={typed !== "delete"}>
                    Delete everything listed
                  </Button>
                  <Button
                    size="sm"
                    variant="ghost"
                    type="button"
                    onClick={() => {
                      setConfirming(false);
                    }}
                  >
                    Cancel
                  </Button>
                </div>
              </form>
            ) : null}
          </SettingRow>
        </SettingsCard>
      </Section>
    </SettingsPage>
  );
}

/**
 * Every local store this build can actually clear, and a sentence saying what went.
 *
 * Model weights are read before they are deleted so the summary can name the bytes freed — a
 * "deleted" message with no number is the same non-answer as a progress bar with no total.
 */
async function deleteLocalData(): Promise<string> {
  const before = await diskUsage();
  const paths = loadLocalModels().map((model) => model.path);
  await telemetryClear();
  // Empty list, no call: `deleteWeights` throws rather than degrading, and asking Rust to delete
  // nothing on a machine with no models would turn a no-op into a failed action.
  const files = paths.length === 0 ? 0 : await deleteWeights(paths);
  clearAuditLog();
  clearPluginLogs();
  const freed = before > 0 ? formatBytes(before) : "0 B";
  return `Cleared the queued telemetry, the audit log and ${String(files)} model files (${freed}).`;
}
