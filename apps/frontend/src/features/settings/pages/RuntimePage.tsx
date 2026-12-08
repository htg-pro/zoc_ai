/**
 * Settings → Runtime — 05-settings-pages.md §5.9, frame `png/24-settings-runtime.png`.
 *
 * ## Two engines run; several can be installed
 *
 * The export draws LM Studio's engine manager: downloadable llama.cpp builds with versions, sizes and
 * compatibility pills. This page is that, plus the two processes that are actually running.
 *
 * * **Engines** lists the live pair — the `llama-server` Desktop_Core supervises and Agent_Runtime, the
 *   Node process that owns the tool loop — and reports what the supervisors say about them: state,
 *   port, the resident model, and the exact launch parameters (`n_ctx`, `n_gpu_layers`, `n_threads`,
 *   `n_batch`, `flash_attn`). Those come from `llamacpp_status`, which reports **what the engine did**,
 *   not what was asked of it: a build with no GPU backend reports `n_gpu_layers: 0` even when 48 were
 *   requested, and this page shows the 0.
 * * **Installed / available builds** is `features/settings/EngineBuilds.tsx` — the engine registry, over
 *   `ggml-org/llama.cpp`'s own releases. It is a separate module because it owns network state, an
 *   install lifecycle and its own error surface, none of which the status rows here have.
 *
 * The engine a load will use is a *selection*, not a fact about the bundle any more, so this page names
 * it: `binary_source` says whether the last load resolved to a downloaded build, the bundled sidecar or
 * a dev `PATH`, which is what makes "I installed Vulkan and still see ngl 0" answerable.
 *
 * ## Acceleration: two readings, because they disagree
 *
 * The export's build cards are really one question — "is this machine accelerated?" — and it takes two
 * producers to answer honestly, so both are on the page:
 *
 * * **What the hardware could run.** `probe_hardware` reads the PCI vendor, the bound kernel driver and
 *   the card count, so `recommendedRuntime` names CUDA / ROCm / Vulkan / CPU from a reading instead of a
 *   guess — the same verdict onboarding §3.2 preselects.
 * * **What the engine actually did.** A machine with an amdgpu card is a ROCm machine, and the bundled
 *   `llama-server` is still CPU-only off macOS (`scripts/build_llamacpp.py`), which the engine reports
 *   itself through `gpu_offload_unsupported`. Printing only the first reading would promise an offload
 *   this build cannot perform; printing only the second would blame the hardware for the build. The
 *   registry above is the fix for that gap, and this section is how a user sees they need it.
 *
 * The engine half stays unknown until a model is resident, and says so: `gpu_offload_unsupported` is
 * what `llama-server` said on stderr when it was handed `-ngl`, so before the first load there is
 * nothing to report rather than a `false` meaning "GPU works".
 *
 * Both header actions are the export's. "Copy Info" copies the same status this page renders, which is
 * the thing a bug report needs; "Community" has no URL in this build and says so.
 */

import { CircleStop, Copy, PlaneTakeoff, RotateCcw, Users } from "lucide-react";
import { useEffect, useRef, useState } from "react";

import { Button, Pill, Section, SettingRow, SettingsCard, Toggle } from "@/components/ui";
import { describeGpu, recommendedRuntime, RUNTIME_LABEL } from "@/features/onboarding/store";
import { copyText } from "@/lib/clipboard";
import { MISSING } from "@/lib/format-elapsed";
import {
  agentRuntimeStatus,
  llamacppStatus,
  llamacppUnload,
  onLlamaCppStatus,
  onRuntimeStatus,
  preflight,
  probeHardware,
  runtimeRestart,
  type HardwareProfile,
  type LlamaCppStatus,
  type PreflightReport,
  type RuntimeStatus,
} from "@/lib/tauri-bridge";

import { EngineBuilds } from "../EngineBuilds";
import { offloadReading } from "../engine-labels";
import { SettingsPage } from "../SettingsPage";

/** Preflight outcome → the pill tone that already means that in this app. */
const PREFLIGHT_TONE: Readonly<Record<string, "add" | "warn" | "del">> = {
  pass: "add",
  warn: "warn",
  fail: "del",
};

const ENGINE_TONE: Record<string, "add" | "warn" | "del" | "neutral"> = {
  ready: "add",
  running: "add",
  starting: "warn",
  stopped: "neutral",
  crashed: "del",
  error: "del",
};

/** What `binary_source` means, in the row's own words. `none` is "no load has happened yet". */
const ENGINE_SOURCE_NOTE: Readonly<Record<string, string>> = {
  installed: "A build you downloaded here. Selected in Installed builds below.",
  bundled: "The build that ships with the app — the fallback when nothing is selected.",
  path: "A llama-server found on PATH. Dev builds only; the bundle is what ships.",
  none: "Nothing has been loaded yet, so no binary has been resolved.",
};

/** "an AMD card on amdgpu · 11.98 GB VRAM · 2 GPUs" — the evidence under the verdict. */
function cardLine(profile: HardwareProfile): string {
  const vram =
    profile.gpu_memory_gb === null
      ? `VRAM ${MISSING}`
      : `${profile.gpu_memory_gb.toFixed(2)} GB VRAM`;
  const count = profile.gpu_count ?? 0;
  return [describeGpu(profile), vram, ...(count > 1 ? [`${String(count)} GPUs`] : [])].join(" · ");
}

export function RuntimePage() {
  const [engine, setEngine] = useState<LlamaCppStatus | null>(null);
  const engineEvents = useRef(0);
  const [runtime, setRuntime] = useState<RuntimeStatus | null>(null);
  const [profile, setProfile] = useState<HardwareProfile | null>(null);
  const [copied, setCopied] = useState(false);
  const [restarting, setRestarting] = useState(false);
  const [restartError, setRestartError] = useState<string | null>(null);
  const [unloading, setUnloading] = useState(false);
  const [unloadError, setUnloadError] = useState<string | null>(null);
  const [checks, setChecks] = useState<PreflightReport | null>(null);
  const [rechecking, setRechecking] = useState(false);
  const [checkError, setCheckError] = useState<string | null>(null);

  useEffect(() => {
    let live = true;
    let observedEngine = false;
    let observedRuntime = false;
    void Promise.allSettled([
      llamacppStatus(),
      agentRuntimeStatus(),
      probeHardware(),
      preflight(),
    ]).then(([llama, sidecar, hardware, report]) => {
      if (!live) return;
      if (!observedEngine) setEngine(llama.status === "fulfilled" ? llama.value : null);
      if (!observedRuntime) setRuntime(sidecar.status === "fulfilled" ? sidecar.value : null);
      // Re-run on mount rather than reading the startup result: the two conditions most worth
      // knowing about — a deleted engine build, a disk that filled up — happen *after* launch, and a
      // cached verdict from then would be the stalest thing on the page.
      setChecks(report.status === "fulfilled" ? report.value : null);
      if (report.status === "rejected")
        setCheckError(
          report.reason instanceof Error
            ? report.reason.message
            : "The preflight check could not run.",
        );
      // One probe on mount, not a subscription: the card in the machine does not change while the
      // popup is open, and §5.10's live RAM/VRAM feed is the Hardware page's own.
      setProfile(hardware.status === "fulfilled" ? hardware.value : null);
    });
    // Both supervisors push their own state, so the page does not poll.
    const stops: (() => void)[] = [];
    const keep = (stop: () => void) => {
      if (live) stops.push(stop);
      else stop();
    };
    void onLlamaCppStatus((status) => {
      if (live) {
        observedEngine = true;
        engineEvents.current += 1;
        setEngine(status);
      }
    })
      .then(keep)
      .catch(() => undefined);
    void onRuntimeStatus((status) => {
      if (live) {
        observedRuntime = true;
        setRuntime(status);
      }
    })
      .then(keep)
      .catch(() => undefined);
    return () => {
      live = false;
      for (const stop of stops) stop();
    };
  }, []);

  const engineState =
    engine === null ? "unavailable" : (engine.state ?? (engine.running ? "ready" : "stopped"));
  const runtimeState =
    runtime === null
      ? "unavailable"
      : (runtime.status ?? (runtime.running ? "running" : "stopped"));
  /* The two halves of the acceleration answer: what the machine could run, and what the engine did run.
   * `recommendedRuntime` returns `cpu` for an unprobed machine, so the verdict is only rendered when
   * there is a profile behind it — an unprobed build says `—` rather than "CPU only". */
  const backend = recommendedRuntime(profile);
  const offload = offloadReading(engine);

  return (
    <SettingsPage
      title="Runtime"
      actions={
        <>
          <Button
            size="sm"
            variant="secondary"
            icon={Copy}
            onClick={() => {
              void copyText(JSON.stringify({ engine, runtime, hardware: profile }, null, 2)).then(
                setCopied,
              );
            }}
          >
            {copied ? "Copied" : "Copy Info"}
          </Button>
          <Button
            size="sm"
            variant="secondary"
            icon={Users}
            disabled
            title="No community URL is configured for this build."
          >
            Community
          </Button>
        </>
      }
    >
      {checks === null && checkError === null && !rechecking ? null : (
        <Section title="Preflight">
          {checkError ? (
            <p role="alert" aria-label="Preflight check failure" className="text-[12px] text-del">
              {checkError}
            </p>
          ) : null}
          {checks === null ? null : (
            <>
              <p className="font-ui text-[10.5px] text-text-3">
                {checks.ready
                  ? "Everything this app needs before it can run a model is present."
                  : "Something this app needs is missing. The failing rows below say what and why."}
              </p>
              <SettingsCard>
                {checks.checks.map((check) => (
                  <SettingRow
                    key={check.id}
                    title={check.name}
                    description={
                      check.remedy === null ? check.detail : `${check.detail} ${check.remedy}`
                    }
                    control={
                      <Pill size="sm" tone={PREFLIGHT_TONE[check.outcome]}>
                        {check.outcome}
                      </Pill>
                    }
                  />
                ))}
              </SettingsCard>
            </>
          )}
          <Button
            size="sm"
            variant="secondary"
            icon={PlaneTakeoff}
            className="self-start"
            disabled={rechecking}
            onClick={() => {
              setRechecking(true);
              setCheckError(null);
              void preflight()
                .then(setChecks)
                .catch((cause: unknown) => {
                  setChecks(null);
                  setCheckError(
                    cause instanceof Error ? cause.message : "The preflight check could not run.",
                  );
                })
                .finally(() => {
                  setRechecking(false);
                });
            }}
          >
            {rechecking ? "Checking…" : "Re-check"}
          </Button>
        </Section>
      )}

      <EngineBuilds profile={profile} />

      <Section title="Engine binary">
        <SettingsCard>
          <SettingRow
            title="Engine the last load used"
            description={ENGINE_SOURCE_NOTE[engine?.binary_source ?? "none"]}
            control={
              <span className="font-mono text-[11px] text-text-1">
                {engine?.binary_path ?? MISSING}
              </span>
            }
          />
          <SettingRow
            title="Auto-update engines"
            description="Builds are fetched on request from llama.cpp's own releases; nothing here updates one on its own."
            disabled
            control={
              <Toggle
                checked={false}
                disabled
                title="There is no update feed to subscribe to — press Check llama.cpp releases above."
                aria-label="Auto-update engines"
              />
            }
          />
        </SettingsCard>
      </Section>

      <Section title="Acceleration">
        <SettingsCard>
          <SettingRow
            title="Detected accelerator"
            description={
              profile === null
                ? "Hardware could not be probed — this build is running outside the desktop shell."
                : cardLine(profile)
            }
            control={
              profile === null ? (
                <span className="font-mono text-[11px] text-text-3">{MISSING}</span>
              ) : (
                <Pill size="sm" tone={backend === "cpu" ? "neutral" : "accent"}>
                  {RUNTIME_LABEL[backend]}
                </Pill>
              )
            }
          />
          <SettingRow
            title="GPU offload in this build"
            description={offload.detail}
            control={
              /* §5.10's rule, which this page shares: an unavailable value is `—` in text-3, and a soft
               * pill around an em-dash is chrome around nothing. */
              offload.label === MISSING ? (
                <span className="font-mono text-[11px] text-text-3">{MISSING}</span>
              ) : (
                <Pill size="sm" tone={offload.tone}>
                  {offload.label}
                </Pill>
              )
            }
          />
        </SettingsCard>
      </Section>

      <Section title="Engines">
        <SettingsCard>
          <SettingRow
            title="llama.cpp"
            status={
              unloadError === null ? undefined : (
                <span className="font-ui text-[10.5px] text-del">
                  Unload failed — the model is still resident: {unloadError}
                </span>
              )
            }
            description={
              <span className="font-mono">
                {engine === null
                  ? "Desktop_Core did not answer."
                  : [
                      engine.base_url ?? `${engine.host ?? MISSING}:${String(engine.port ?? 0)}`,
                      engine.loaded_model_id ?? "no model loaded",
                      `ctx ${engine.n_ctx === null ? MISSING : String(engine.n_ctx)}`,
                      `ngl ${engine.n_gpu_layers === null ? MISSING : String(engine.n_gpu_layers)}`,
                      `threads ${engine.n_threads === null ? MISSING : String(engine.n_threads)}`,
                      `batch ${engine.n_batch === null ? MISSING : String(engine.n_batch)}`,
                      `flash-attn ${engine.flash_attn === null ? MISSING : String(engine.flash_attn)}`,
                    ].join(" · ")}
              </span>
            }
            control={
              <>
                <Pill size="sm" tone={ENGINE_TONE[engineState] ?? "neutral"}>
                  {engineState}
                </Pill>
                {/* The engine's own exit. Present only while something is resident, because unloading
                    nothing is not an action — and this is the page that reports the residency, so it is
                    where a user who read "13.8 GB in RAM" arrives looking for the way out. */}
                {engine?.loaded_model_id === null || engine === null ? null : (
                  <Button
                    size="sm"
                    variant="secondary"
                    icon={CircleStop}
                    disabled={unloading}
                    title="Stops llama-server and gives its RAM and VRAM back. Registrations are untouched."
                    onClick={() => {
                      const observedEvents = engineEvents.current;
                      setUnloading(true);
                      setUnloadError(null);
                      void llamacppUnload()
                        .then((status) => {
                          if (observedEvents === engineEvents.current) setEngine(status);
                        })
                        .catch((cause: unknown) => {
                          /* A failed unload must be visible: the memory is still held, and a button
                           * that reported success while 10 GB stayed in VRAM is the bug this catch
                           * exists for. */
                          setUnloadError(cause instanceof Error ? cause.message : String(cause));
                        })
                        .finally(() => {
                          setUnloading(false);
                        });
                    }}
                  >
                    {unloading ? "Unloading…" : "Unload"}
                  </Button>
                )}
              </>
            }
          />
          <SettingRow
            title="Agent_Runtime"
            description={
              <span className="font-mono">
                {runtime === null
                  ? "Desktop_Core did not answer."
                  : `port ${runtime.port === null ? MISSING : String(runtime.port)} · ${String(runtime.restarts)} restarts${runtime.last_error === null ? "" : ` · ${runtime.last_error}`}`}
              </span>
            }
            control={
              <>
                <span data-runtime-state={runtimeState}>
                  <Pill size="sm" tone={ENGINE_TONE[runtimeState] ?? "neutral"}>
                    {runtimeState}
                  </Pill>
                </span>
                <Button
                  size="sm"
                  variant="secondary"
                  icon={RotateCcw}
                  disabled={restarting || runtime === null}
                  title={
                    runtime === null
                      ? "The desktop runtime has not reported a status yet."
                      : undefined
                  }
                  onClick={() => {
                    setRestarting(true);
                    setRestartError(null);
                    void runtimeRestart()
                      .catch((cause: unknown) => {
                        setRestartError(
                          cause instanceof Error
                            ? cause.message
                            : "The agent runtime could not restart.",
                        );
                      })
                      .finally(() => {
                        setRestarting(false);
                      });
                  }}
                >
                  {restarting ? "Restarting…" : "Restart"}
                </Button>
              </>
            }
          />
          {restartError ? (
            <p role="alert" aria-label="Runtime restart failure" className="text-[12px] text-del">
              {restartError}
            </p>
          ) : null}
        </SettingsCard>
      </Section>
    </SettingsPage>
  );
}
