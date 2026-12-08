/**
 * Settings → Developer — 05-settings-pages.md §5.13, frame `png/28-settings-developer.png`.
 *
 * ## The two things this build can actually do
 *
 * `agent_crash_reports` returns Agent_Runtime's crash records — timestamp, exit code, reason, the last
 * log lines, and the version triple — and `agent_crash_reports_clear` empties them. That is the whole
 * of "Logs & diagnostics" that exists, and it is the half a developer actually asks for.
 *
 * "Create bundle" is real and composes from what is already reachable: the crash records, the hardware
 * probe, the runtime status and the effective settings, written with `fs_write_text` into the workspace
 * and then revealed. §5.13 asks for secrets to be stripped — nothing in the bundle carries one, and the
 * assembly below says which fields it takes rather than serialising an object wholesale.
 *
 * ## What is not here
 *
 * There is no logger with levels: `telemetry_log` writes consent-gated diagnostic events, not
 * application logs, and no file sink exists. Devtools open with the webview's own shortcut and are not
 * in this build's capability set. The three "Experimental" rows name features that do not exist, so they
 * carry the export's violet pill and say so — an experimental flag nothing reads is worse than none,
 * because it implies a feature is one switch away.
 */

import { FileDown, RotateCcw, Trash2 } from "lucide-react";
import { useEffect, useState } from "react";

import { Button, Pill, Section, SettingRow, SettingsCard, Toggle } from "@/components/ui";
import { MISSING } from "@/lib/format-elapsed";
import { effectiveSettings, SHOW_TOKEN_COUNTS_KEY } from "@/lib/settings";
import {
  agentCrashReports,
  agentCrashReportsClear,
  agentRuntimeStatus,
  devtoolsOpen,
  fsReveal,
  fsWriteText,
  llamacppStatus,
  probeHardware,
  toggleDevtools,
  type CrashReport,
} from "@/lib/tauri-bridge";
import { useWorkingPage } from "@/screens/working-page-store";

import { RegistryRow } from "../RegistryRow";
import { SettingsPage } from "../SettingsPage";

/** The three rows §5.13 wants marked, and the reason each is inert. */
const EXPERIMENTS: readonly { title: string; description: string; why: string }[] = [
  {
    title: "Prompt cache inspector",
    description: "Would show which prefix llama-server reused per turn.",
    why: "llama-server reports no cache hit information through this supervisor.",
  },
  {
    title: "Raw model I/O panel",
    description: "Would show the exact request and response bodies of a run.",
    why: "Agent_Runtime does not expose a raw-frame stream; the transcript is the parsed view.",
  },
  {
    title: "Local eval harness",
    description: "Would score a model against a fixed task set on this machine.",
    why: "No eval harness ships in this build.",
  },
];

export function DeveloperPage() {
  const workspaceRoot = useWorkingPage().workspaceRoot;
  const [reports, setReports] = useState<CrashReport[] | null>(null);
  const [bundle, setBundle] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  /* `null` means no desktop shell to open an inspector in — the browser-preview case, and the only
   * reason this row is ever disabled now. */
  const [devtools, setDevtools] = useState<boolean | null>(null);

  useEffect(() => {
    let live = true;
    void devtoolsOpen().then((open) => {
      if (live) setDevtools(open);
    });
    return () => {
      live = false;
    };
  }, []);

  const load = () => {
    void agentCrashReports().then(setReports);
  };
  useEffect(load, []);

  return (
    <SettingsPage title="Developer">
      <Section title="Logs & diagnostics">
        <SettingsCard>
          <SettingRow
            title="Crash reports"
            description={
              reports === null
                ? "Reading Agent_Runtime's crash records…"
                : reports.length === 0
                  ? "Agent_Runtime has not crashed on this machine."
                  : `${String(reports.length)} record${reports.length === 1 ? "" : "s"}, newest first. Each carries the exit code, the reason and the last log lines.`
            }
            status={
              reports === null || reports.length === 0 ? null : (
                <ul className="flex flex-col gap-1">
                  {reports.slice(0, 3).map((report) => (
                    <li key={report.timestamp} className="font-mono text-[10.5px] text-text-3">
                      {`${report.timestamp} · exit ${report.exit_code === null ? MISSING : String(report.exit_code)} · ${report.reason}`}
                    </li>
                  ))}
                </ul>
              )
            }
            control={
              <>
                <Button
                  size="sm"
                  variant="ghost"
                  icon={RotateCcw}
                  aria-label="Re-read crash reports"
                  onClick={load}
                />
                <Button
                  size="sm"
                  variant="danger"
                  icon={Trash2}
                  disabled={reports === null || reports.length === 0}
                  onClick={() => {
                    void agentCrashReportsClear().then(load);
                  }}
                >
                  Clear
                </Button>
              </>
            }
          />
          <SettingRow
            title="Log level"
            description="No application logger exists — telemetry_log writes consent-gated events, not levelled logs."
            disabled
            control={<span className="font-mono text-[11px] text-text-3">{MISSING}</span>}
          />
          <SettingRow
            title="Diagnostics bundle"
            description={
              workspaceRoot === null
                ? "Open a workspace first: the bundle is written into it."
                : "Crash records, the hardware probe, both runtime statuses and your settings, as one JSON file."
            }
            status={
              bundle === null ? null : (
                <p role="status" className="font-mono text-[10.5px] text-add">
                  {`Written to ${bundle}`}
                </p>
              )
            }
            control={
              <Button
                size="sm"
                variant="secondary"
                icon={FileDown}
                disabled={workspaceRoot === null || busy}
                onClick={() => {
                  if (workspaceRoot === null) return;
                  setBusy(true);
                  void writeDiagnostics(workspaceRoot)
                    .then(setBundle)
                    .finally(() => {
                      setBusy(false);
                    });
                }}
              >
                {busy ? "Collecting…" : "Create bundle"}
              </Button>
            }
          />
        </SettingsCard>
      </Section>

      <Section title="Debug tools">
        <SettingsCard>
          <SettingRow
            title="Enable devtools"
            description={
              devtools === null
                ? "Devtools are Desktop_Core's to open; this build is running outside the desktop shell."
                : "The webview's own inspector, in this build. Opens against the running window — the same panel the dev shell shows, now reachable from a release."
            }
            disabled={devtools === null}
            control={
              <Toggle
                checked={devtools ?? false}
                disabled={devtools === null}
                title={
                  devtools === null
                    ? "No desktop shell to open an inspector in."
                    : "Calls open_devtools / close_devtools on the main window."
                }
                aria-label="Enable devtools"
                onCheckedChange={(on) => {
                  void toggleDevtools(on).then(setDevtools);
                }}
              />
            }
          />
          <SettingRow
            title="Verbose agent traces"
            description="Agent_Runtime's frame stream is what the transcript renders; there is no second verbosity to raise."
            disabled
            control={
              <Toggle
                checked={false}
                disabled
                title="No trace level crosses the runtime boundary."
                aria-label="Verbose agent traces"
              />
            }
          />
          <RegistryRow
            k={SHOW_TOKEN_COUNTS_KEY}
            description="The same switch as Settings → Chat: one value, so the run header cannot disagree with itself."
          />
          <SettingRow
            title="Reload window on config change"
            description="Settings apply live — lib/appearance.ts re-reads on every write — so a reload would only lose state."
            disabled
            control={
              <Toggle
                checked={false}
                disabled
                title="Nothing needs a reload to take effect."
                aria-label="Reload window on config change"
              />
            }
          />
        </SettingsCard>
      </Section>

      <Section title="Experimental">
        <SettingsCard>
          {EXPERIMENTS.map((experiment) => (
            <SettingRow
              key={experiment.title}
              title={experiment.title}
              description={`${experiment.description} ${experiment.why}`}
              disabled
              control={
                <>
                  <Pill size="sm" tone="violet">
                    experimental
                  </Pill>
                  <Toggle
                    checked={false}
                    disabled
                    title={experiment.why}
                    aria-label={experiment.title}
                  />
                </>
              }
            />
          ))}
        </SettingsCard>
      </Section>
    </SettingsPage>
  );
}

/**
 * Collect everything a bug report needs, and nothing that is a secret.
 *
 * Field-by-field rather than a spread: `effectiveSettings()` is safe to include whole because the
 * registry holds no credential — API keys live in the OS keychain, which is exactly why they are there
 * — but the runtime statuses carry a bearer token on the endpoint object, so only the fields named here
 * are copied out of them.
 */
async function writeDiagnostics(workspaceRoot: string): Promise<string> {
  const [reports, hardware, engine, runtime] = await Promise.all([
    agentCrashReports(),
    probeHardware(),
    llamacppStatus(),
    agentRuntimeStatus(),
  ]);
  const bundle = {
    app: __APP_VERSION__,
    hardware,
    settings: effectiveSettings(),
    crashReports: reports,
    engine:
      engine === null
        ? null
        : {
            state: engine.state ?? (engine.running ? "ready" : "stopped"),
            port: engine.port,
            model: engine.loaded_model_id,
            n_ctx: engine.n_ctx,
            n_gpu_layers: engine.n_gpu_layers,
            n_threads: engine.n_threads,
            n_batch: engine.n_batch,
            flash_attn: engine.flash_attn,
          },
    runtime:
      runtime === null
        ? null
        : {
            status: runtime.status ?? (runtime.running ? "running" : "stopped"),
            port: runtime.port,
            restarts: runtime.restarts,
            lastError: runtime.last_error,
          },
  };
  const path = `${workspaceRoot}/zoc-diagnostics.json`;
  await fsWriteText(path, JSON.stringify(bundle, null, 2));
  await fsReveal(path);
  return path;
}
