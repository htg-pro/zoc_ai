/**
 * Settings → Permissions — 05-settings-pages.md §5.8, frame `png/23-settings-permissions.png`.
 *
 * ## Nothing on this page has state of its own
 *
 * §5.8's first line is "Same source of truth as onboarding step 7", and its last is "read that state,
 * do not duplicate it". So every control here writes `lib/trust.ts`'s `PermissionConfig` — the object
 * `evaluatePermission` reads on every gated action, the one §3.7 fills in during setup, and the one
 * `lib/plugins.ts` and `lib/plugin-runtime.ts` already consult before running a contributed command.
 * There is no settings-registry key on this page, deliberately: a preference copy of a policy is the
 * duplicate state the prompt forbids.
 *
 * ## What the three table columns actually read
 *
 * | Column | Producer |
 * |---|---|
 * | Pattern | `config.commandAllowlist` |
 * | Scope | which config answered — the workspace's own, or the default one |
 * | Last used | the newest audit entry whose command matches the pattern |
 *
 * The audit log is `recordDecision`'s, written by `checkAction` on every real gate crossing, so "2 min
 * ago" is a fact rather than a fixture. A pattern nothing has matched yet says `—` rather than
 * "never": the log holds the last 500 decisions, so an old entry may have aged out, and "never" would
 * be a claim the data cannot support.
 *
 * ## One word changed from the export
 *
 * The export writes "Run the project test command after each edit batch"; this says **workspace**,
 * because `__tests__/vocabulary.test.ts` fails the build on the other word and the reason it gives
 * applies exactly here — the user was never offered a project to open.
 *
 * ## The agent's own gate reads this now
 *
 * It did not until P2 item 16. `composition.ts` composed every session with
 * `DEFAULT_PERMISSION_CONFIG`, so this page governed the in-process `checkAction` surfaces —
 * extensions, contributed terminal commands, the store's gated actions — and *not* the runtime's tool
 * gate, which is the one that matters most: a workspace marked trusted, with `npm test` allowlisted,
 * still had every agent tool call gated as though nothing here had been set.
 *
 * The fix was the one this note already prescribed — a change to the run request, not to a settings
 * page. `zoc-transport.ts` sends `getTrustConfig()` as the request's `policy`, and the runtime reads an
 * absent field as the default so an older surface keeps its old behaviour. No second policy was
 * invented on either side, which is what §5.8 asks.
 */

import { Trash2 } from "lucide-react";
import { useEffect, useState, useSyncExternalStore } from "react";

import { Button, Pill, RadioCardGroup, Section, SettingRow, SettingsCard, Toggle } from "@/components/ui";
import { MISSING } from "@/lib/format-elapsed";
import { APPROVAL_MODES, CONFIRMED_MODE, riskyAllowlistPattern } from "@/lib/permission-modes";
import { matchesAllowlist, type RunMode } from "@/lib/permissions-engine";
import {
  addToAllowlist,
  getAuditLog,
  getTrustConfig,
  isActiveTrustWorkspace,
  removeFromAllowlist,
  setCapability,
  setRunMode,
  setTrust,
  subscribeTrust,
  type AuditEntry,
  type CapabilityKey,
} from "@/lib/trust";
import { useWorkingPage } from "@/screens/working-page-store";

import { SettingsPage } from "../SettingsPage";

/** The four capability rows, in the export's order, with the export's sentences. */
const CAPABILITIES: readonly { key: CapabilityKey; title: string; description: string }[] = [
  {
    key: "allowNetwork",
    title: "Network access",
    description: "Let tools fetch documentation and package metadata.",
  },
  {
    key: "allowInstall",
    title: "Install packages",
    description: "Allow pnpm, cargo and pip to add dependencies.",
  },
  {
    key: "allowPush",
    title: "Push to remote",
    description: "Allow git push once a run finishes cleanly.",
  },
  {
    key: "autoRunTests",
    title: "Run tests automatically",
    description: "Run the workspace test command after each edit batch.",
  },
];


export function PermissionsPage() {
  const config = useTrustConfig();
  const audit = useAuditLog();
  const workspaceRoot = useWorkingPage().workspaceRoot;
  const activeScope = useSyncExternalStore(subscribeTrust, () => isActiveTrustWorkspace(workspaceRoot));
  const [pending, setPending] = useState<RunMode | null>(null);
  const [draft, setDraft] = useState<string | null>(null);

  const risk = draft === null ? null : riskyAllowlistPattern(draft);

  return (
    <SettingsPage title="Permissions">
      <Section title="Workspace trust">
        <SettingsCard>
          <SettingRow
            title="Trust this workspace"
            description={activeScope
              ? `Allow language servers and project tools to run code from ${workspaceRoot} under your permission settings.`
              : "Open a workspace to change its trust."}
            control={(ids) => (
              <Toggle
                checked={activeScope && config.trust === "trusted"}
                disabled={!activeScope}
                onCheckedChange={(trusted) => {
                  if (isActiveTrustWorkspace(workspaceRoot)) setTrust(trusted ? "trusted" : "restricted");
                }}
                aria-labelledby={ids.titleId}
                aria-describedby={ids.descriptionId}
              />
            )}
          />
        </SettingsCard>
      </Section>

      <Section title="Approval mode">
        <RadioCardGroup
          className="grid grid-cols-2"
          label="Approval mode"
          value={config.runMode}
          onValueChange={(mode) => {
            // §5.8: Full auto "gets a warn badge and a confirm dialog before it can be selected". The
            // confirmation is inline rather than a modal over a modal — the popup is already a dialog,
            // and a second layer would trap focus inside the first one's trap.
            if (mode === CONFIRMED_MODE) setPending(mode);
            else {
              setPending(null);
              setRunMode(mode);
            }
          }}
          options={[...APPROVAL_MODES]}
        />
        {pending === null ? null : (
          <div
            role="alertdialog"
            aria-label="Confirm full auto"
            className="flex flex-col gap-2 rounded-card border border-warn bg-warn-soft px-4 py-3"
          >
            <p className="font-ui text-[11.5px] leading-[1.5] text-text-1">
              Full auto removes every prompt, including network access and git push. The audit log
              below is the only record you will get.
            </p>
            <div className="flex flex-row items-center gap-2">
              <Button
                size="sm"
                variant="danger"
                onClick={() => {
                  setRunMode(pending);
                  setPending(null);
                }}
              >
                Turn on full auto
              </Button>
              <Button
                size="sm"
                variant="ghost"
                onClick={() => {
                  setPending(null);
                }}
              >
                Keep asking
              </Button>
            </div>
          </div>
        )}
      </Section>

      <Section title="Capabilities">
        <SettingsCard>
          {CAPABILITIES.map((capability) => (
            <SettingRow
              key={capability.key}
              title={capability.title}
              description={capability.description}
              control={(ids) => (
                <Toggle
                  checked={config[capability.key]}
                  onCheckedChange={(next) => {
                    setCapability(capability.key, next);
                  }}
                  aria-labelledby={ids.titleId}
                />
              )}
            />
          ))}
        </SettingsCard>
      </Section>

      <Section title="Command allowlist">
        <p className="font-ui text-[10.5px] text-text-3">
          Patterns that never ask, no matter the approval mode.
        </p>
        <SettingsCard className="px-0 py-0">
          <div className="grid h-[31px] shrink-0 grid-cols-[1fr_110px_110px_30px] items-center gap-3 border-b border-border px-4 font-ui text-[9.5px] font-semibold uppercase tracking-[0.07em] text-text-3">
            <span>Pattern</span>
            <span>Scope</span>
            <span>Last used</span>
            <span className="sr-only">Remove</span>
          </div>
          {config.commandAllowlist.length === 0 ? (
            <p className="px-4 py-5 text-center font-ui text-[11.5px] text-text-3">
              No patterns yet. Every command follows the approval mode above.
            </p>
          ) : (
            config.commandAllowlist.map((pattern) => (
              <div
                key={pattern}
                className="grid h-[44px] shrink-0 grid-cols-[1fr_110px_110px_30px] items-center gap-3 border-b border-border px-4 last:border-b-0"
              >
                <span className="min-w-0 truncate font-mono text-[11.5px] text-text-1">
                  {pattern}
                </span>
                <span>
                  <Pill size="sm">{workspaceRoot === null ? "global" : "workspace"}</Pill>
                </span>
                <span className="font-mono text-[10.5px] text-text-3">
                  {lastUsedLabel(audit, pattern)}
                </span>
                <Button
                  size="sm"
                  variant="ghost"
                  icon={Trash2}
                  aria-label={`Remove ${pattern}`}
                  onClick={() => {
                    removeFromAllowlist("commandAllowlist", pattern);
                  }}
                />
              </div>
            ))
          )}
        </SettingsCard>

        {draft === null ? (
          <Button
            size="sm"
            variant="secondary"
            className="self-start"
            onClick={() => {
              setDraft("");
            }}
          >
            Add pattern
          </Button>
        ) : (
          <form
            className="flex flex-col gap-2"
            onSubmit={(event) => {
              event.preventDefault();
              if (risk !== null) return;
              addToAllowlist("commandAllowlist", draft);
              setDraft(null);
            }}
          >
            <div className="flex flex-row items-center gap-2">
              <input
                autoFocus
                aria-label="Command pattern"
                aria-invalid={risk !== null}
                value={draft}
                onChange={(event) => {
                  setDraft(event.target.value);
                }}
                placeholder="pnpm test *"
                className="h-[30px] min-w-0 flex-1 rounded-control border border-border-2 bg-bg-3 px-2 font-mono text-[11.5px] text-text-1 outline-none placeholder:text-text-3 focus-visible:border-accent"
              />
              <Button size="sm" type="submit" disabled={risk !== null}>
                Add
              </Button>
              <Button
                size="sm"
                variant="ghost"
                type="button"
                onClick={() => {
                  setDraft(null);
                }}
              >
                Cancel
              </Button>
            </div>
            {risk === null ? null : (
              <p role="alert" className="font-ui text-[10.5px] text-del">
                {risk}
              </p>
            )}
          </form>
        )}
      </Section>
    </SettingsPage>
  );
}

/** The newest gate crossing this pattern covers, as the export's relative time. */
function lastUsedLabel(audit: readonly AuditEntry[], pattern: string): string {
  let newest: number | null = null;
  for (const entry of audit) {
    if (!matchesAllowlist([pattern], entry.name)) continue;
    if (newest === null || entry.ts > newest) newest = entry.ts;
  }
  if (newest === null) return MISSING;
  return agoLabel(Date.now() - newest);
}

/** The export's "2 min ago" / "1 h ago" — coarser than `compactElapsed`, which pairs two units. */
function agoLabel(ms: number): string {
  const minutes = Math.floor(ms / 60_000);
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${String(minutes)} min ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${String(hours)} h ago`;
  return `${String(Math.floor(hours / 24))} d ago`;
}

function useTrustConfig() {
  const [config, setConfig] = useState(getTrustConfig);
  useEffect(() => subscribeTrust(() => setConfig(getTrustConfig())), []);
  return config;
}

/**
 * `useState` + `subscribeTrust` rather than `useSyncExternalStore`: `getAuditLog` copies the array on
 * every call, and a snapshot that is never reference-equal to the last one makes React loop.
 */
function useAuditLog() {
  const [log, setLog] = useState(getAuditLog);
  useEffect(() => subscribeTrust(() => setLog(getAuditLog())), []);
  return log;
}
