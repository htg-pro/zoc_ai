/**
 * Settings → Hardware — 05-settings-pages.md §5.10, frame `png/25-settings-hardware.png`.
 *
 * §5.10's own instruction is the whole design of this page: "Read hardware through one Tauri command
 * returning a typed struct; when a value is unavailable show '—' in text-3, never a fake number."
 * `HardwareProfile` carries nine readings — three memory figures, the GPU's PCI vendor, its bound kernel
 * driver and the card count, and the CPU's brand with its core/lane split — and `shell/runtime.ts`'s 1 Hz
 * feed adds live RAM/VRAM/CPU from `GET /v1/hardware`.
 *
 * The em-dashes moved when the probe grew. This page used to draw one for the CPU's name and say the
 * counts had "no producer in this build", which stopped being true the moment `crates/hardware-probe`
 * started reading them for onboarding §3.2 — a settings page that reports a value as unavailable while
 * the wizard three screens back prints it is the same drift as a fake number, in the other direction. So
 * the CPU row names the chip and the GPU row names the vendor and driver.
 *
 * What genuinely still has no producer: the GPU's marketing name (`NVIDIA RTX 4070`) and its
 * temperature, per-card VRAM, and the CPU's vector-extension flags. None is in DRM sysfs or `sysinfo`,
 * and reading them would mean shelling out to `nvidia-smi`/`lscpu` from a probe with a 500 ms budget.
 * Those keep the dash.
 *
 * That is not a placeholder page: the Resource Monitor is live, the memory capacities are real, and the
 * GPU-offload row writes the same `n_gpu_layers` that onboarding §3.5 wrote and `llama-server` is
 * actually launched with.
 */

import { useEffect, useState } from "react";

import {
  Meter,
  Pill,
  Segmented,
  Section,
  Select,
  SettingRow,
  SettingsCard,
  Slider,
  Toggle,
  TwoCol,
  WarnStrip,
} from "@/components/ui";
import { MISSING } from "@/lib/format-elapsed";
import { cn } from "@/lib/utils";
import {
  DEFAULT_N_GPU_LAYERS,
  DEFAULT_KV_CACHE_TYPE,
  DEFAULT_KV_OFFLOAD,
  KV_CACHE_CHOICES,
  defaultDeviceNames,
  deviceEnabled,
  devicesAfterToggle,
  enabledDeviceNames,
  gpuLayersForExecutionMode,
  loadLocalModels,
  localExecutionMode,
  localModelFit,
  saveLocalModels,
  subscribeLocalModels,
  type HardwareFit,
  type LocalModel,
} from "@/lib/local-models";
import {
  ggufMetadata,
  isMoeModel,
  llamacppDevices,
  probeHardware,
  type EngineDevice,
  type GgufMetadata,
  type GpuCard,
  type HardwareProfile,
} from "@/lib/tauri-bridge";
import { useRuntimeStats } from "@/shell/runtime";

import { SettingsPage } from "../SettingsPage";

/** The fit pill's tone, in the vocabulary `LocalModels.tsx` already uses for the same three states. */
const FIT_TONE = { fits: "add", tight: "warn", exceeds: "del" } as const;

export function HardwarePage() {
  const [profile, setProfile] = useState<HardwareProfile | null>(null);
  const models = useLocalModels();
  const engine = useEngineDevices();
  /* The whole stats object, unlike the status bar's per-selector hooks: §1.2's "never re-render the
   * whole bar per sample" is about a 26px strip that is always mounted, and this page is neither. */
  const stats = useRuntimeStats();

  useEffect(() => {
    let live = true;
    void probeHardware().then((next) => {
      if (live) setProfile(next);
    });
    return () => {
      live = false;
    };
  }, []);

  const gb = (value: number | null | undefined) => formatGb(value);

  /* The GPU-offload row edits the resident model's own layer count — the value `llama_server.rs`
   * passes as `-ngl`, and the one onboarding step 5 set. One field, three surfaces, which is what
   * §5.14 demands of the same value. */
  const resident = models[0] ?? null;
  const nGpuLayers = resident?.n_gpu_layers ?? DEFAULT_N_GPU_LAYERS;
  const executionMode = localExecutionMode(nGpuLayers);
  const kvOffload = resident?.kv_offload ?? DEFAULT_KV_OFFLOAD;
  const kvCacheType = resident?.kv_cache_type ?? DEFAULT_KV_CACHE_TYPE;
  const header = useGgufHeader(resident);
  /* A dense model has no experts to place, so the control is absent rather than disabled — there is
   * nothing about it a user could act on. `block_count` is the slider's ceiling and the value that
   * means "all of them", because `--n-cpu-moe <block_count>` is what `--cpu-moe` expands to. */
  const moeLayers = header?.block_count ?? 0;
  /* The model's real transformer depth, or `null` when the header would not parse. Used by the layer
   * slider as its ceiling and by the row as the denominator — the same number `classify_fit` now divides
   * by, so the UI and the fit verdict cannot disagree about what "48 layers" means. */
  const modelDepth = header?.block_count ?? null;
  const nCpuMoe = Math.min(resident?.n_cpu_moe ?? 0, moeLayers);
  const fit = useModelFit(resident, nGpuLayers);
  const executionDescription =
    executionMode === "cpu"
      ? "System RAM only. llama.cpp starts with --device none."
      : executionMode === "gpu"
        ? "VRAM-first. All supported layers are offloaded; llama.cpp still uses some system RAM."
        : "Split across system RAM and VRAM using the layer limit below.";

  return (
    <SettingsPage title="Hardware">
      <TwoCol>
        <Section title="CPU">
          <SettingsCard>
            <SettingRow
              title={profile?.cpu_model ?? MISSING}
              description={cpuLine(profile)}
              control={
                <Pill size="sm">
                  {stats.cpu === null ? MISSING : `${stats.cpu.percent.toFixed(0)} % busy`}
                </Pill>
              }
            />
          </SettingsCard>
        </Section>
        <Section title="Memory capacity">
          <SettingsCard>
            <SettingRow
              title="RAM"
              description="Total system memory, as the probe reports it."
              control={
                <span className="font-mono text-[11px] text-text-1">
                  {gb(profile?.system_memory_gb)}
                </span>
              }
            />
            <SettingRow
              title="VRAM"
              description="Total memory on the GPU the runtime would offload to."
              control={
                <span className="font-mono text-[11px] text-text-1">
                  {gb(profile?.gpu_memory_gb)}
                </span>
              }
            />
          </SettingsCard>
        </Section>
      </TwoCol>

      <Section title="Model execution">
        <SettingsCard>
          <SettingRow
            title={resident?.name ?? "No local model configured"}
            description={
              resident === null
                ? "Add a GGUF model before choosing where its weights run."
                : `${executionDescription} Applies on the next load.`
            }
            status={
              /* The verdict for the mode that is selected, from the same `classify_fit` the load runs.
                 Without it the three buttons are a preference with no consequence shown: Hybrid at 48
                 layers either splits a 20 GB model across a 12 GB card and 32 GB of RAM or does not fit
                 at all, and the arithmetic is the only thing that knows which. */
              fit === null ? undefined : (
                <span
                  className={cn(
                    "font-ui text-[10.5px]",
                    fit.state === "exceeds"
                      ? "text-del"
                      : fit.state === "tight"
                        ? "text-warn"
                        : "text-add",
                  )}
                >
                  {fit.reason}
                </span>
              )
            }
            control={
              <>
                {fit === null ? null : (
                  <Pill size="sm" tone={FIT_TONE[fit.state]}>
                    {fit.state}
                  </Pill>
                )}
                <Segmented
                  label="Model execution mode"
                  size="sm"
                  value={executionMode}
                  options={[
                    { value: "cpu", label: "CPU", disabled: resident === null },
                    { value: "hybrid", label: "Hybrid", disabled: resident === null },
                    { value: "gpu", label: "GPU-first", disabled: resident === null },
                  ]}
                  onChange={(mode) => {
                    if (resident === null) return;
                    saveLocalModels(
                      models.map((model) =>
                        model.id === resident.id
                          ? {
                              ...model,
                              n_gpu_layers: gpuLayersForExecutionMode(mode, model.n_gpu_layers),
                            }
                          : model,
                      ),
                    );
                  }}
                />
              </>
            }
          />
          <SettingRow
            title="GPU layer limit"
            description={layerLimitDescription(resident, executionMode, modelDepth)}
            control={
              <span className="font-mono text-[11px] text-text-1">
                {resident === null
                  ? MISSING
                  : modelDepth === null
                    ? `${String(nGpuLayers)} layers`
                    : `${String(Math.min(nGpuLayers, modelDepth))} of ${String(modelDepth)} layers`}
              </span>
            }
          >
            {resident !== null && executionMode === "hybrid" ? (
              <Slider
                aria-label="GPU offload layers"
                min={1}
                /* The model's real depth when the header gave one, not a constant. A 65-block model
                   offered a slider up to 98, where everything past 65 was the same "all of them" —
                   three dead-zone stops out of four, and no way to see that 48 was already 74 % of the
                   model. 98 survives as the fallback for a header that would not parse. */
                max={modelDepth ?? 98}
                value={Math.min(nGpuLayers, modelDepth ?? 98)}
                onChange={(next) => {
                  saveLocalModels(
                    models.map((model) =>
                      model.id === resident.id ? { ...model, n_gpu_layers: next } : model,
                    ),
                  );
                }}
              />
            ) : null}
          </SettingRow>
          {/* Present only for a Mixture-of-Experts model. A dense one has no experts to place, so the
              row is absent rather than disabled — there would be nothing for a user to act on. */}
          {resident !== null && isMoeModel(header) && moeLayers > 0 ? (
            <SettingRow
              title="Keep MoE experts in system RAM"
              description={moeDescription(header, nCpuMoe, moeLayers, executionMode)}
              disabled={executionMode === "cpu"}
              control={
                <span className="font-mono text-[11px] text-text-1">
                  {executionMode === "cpu"
                    ? MISSING
                    : nCpuMoe === 0
                      ? "off"
                      : `${String(nCpuMoe)} / ${String(moeLayers)} layers`}
                </span>
              }
            >
              {executionMode === "cpu" ? null : (
                <Slider
                  aria-label="MoE expert layers in system RAM"
                  min={0}
                  max={moeLayers}
                  value={nCpuMoe}
                  onChange={(next) => {
                    saveLocalModels(
                      models.map((model) =>
                        model.id === resident.id ? { ...model, n_cpu_moe: next } : model,
                      ),
                    );
                  }}
                />
              )}
            </SettingRow>
          ) : null}
        </SettingsCard>
      </Section>

      <Section title="GPUs">
        <SettingsCard>
          {/* One row per DRM card the probe read, not one row for the machine. The single-row version
              reported the largest card's VRAM and said nothing about the others, which is precisely the
              card that breaks loads: llama.cpp enumerates every one of them and offloads to every one
              of them unless told otherwise. */}
          {(profile?.gpus ?? []).map((card) => (
            <SettingRow
              key={card.index}
              title={cardTitle(card)}
              description={cardLine(card, profile)}
              control={<Pill size="sm">{gb(card.memory_gb)}</Pill>}
            />
          ))}
          {(profile?.gpus ?? []).length === 0 ? (
            <SettingRow
              title={gpuTitle(profile)}
              description={gpuLine(profile)}
              control={<Pill size="sm">{gb(profile?.gpu_memory_gb)}</Pill>}
            />
          ) : null}
          {/* The engine's own device list, which is a different question from the rows above: those read
              DRM sysfs and describe the machine, this asks the llama-server that would load next what it
              can reach. On a two-card machine the CPU-only bundle answers with nothing, and that empty
              answer is the one a user needs — it names the install as the missing step. */}
          {engine.devices.map((device, index) => (
            <SettingRow
              key={device.name}
              title={`${device.name} · ${device.description}`}
              description={deviceLine(device, resident, executionMode, engine.devices)}
              disabled={resident === null || executionMode === "cpu"}
              control={
                <>
                  <Pill size="sm">{mib(device.total_mib)}</Pill>
                  <Toggle
                    checked={
                      executionMode === "cpu"
                        ? false
                        : deviceEnabled(resident?.devices, engine.devices, device.name)
                    }
                    disabled={
                      resident === null ||
                      executionMode === "cpu" ||
                      isLastEnabled(resident.devices, engine.devices, device.name)
                    }
                    title={deviceToggleTitle(resident, engine.devices, device.name, executionMode)}
                    aria-label={`Offload to ${device.name}`}
                    onCheckedChange={(on) => {
                      if (resident === null) return;
                      saveLocalModels(
                        models.map((model) =>
                          model.id === resident.id
                            ? {
                                ...model,
                                devices: devicesAfterToggle(
                                  model.devices,
                                  engine.devices,
                                  device.name,
                                  on,
                                ),
                              }
                            : model,
                        ),
                      );
                    }}
                  />
                </>
              }
            >
              {/* One hint under the first row rather than a repeated sentence: the ordering is the
                  fact worth stating, and it is a property of the list, not of a device. */}
              {index === 0 && engine.devices.length > 1 ? (
                <span className="font-ui text-[10.5px] text-text-3">
                  {defaultHint(engine.devices)}
                </span>
              ) : null}
            </SettingRow>
          ))}
          {engine.devices.length === 0 ? (
            <SettingRow
              title="Offload devices"
              description={engine.note}
              control={<span className="font-mono text-[11px] text-text-3">{MISSING}</span>}
            />
          ) : null}
          <SettingRow
            title="KV cache precision"
            description={kvCacheDescription(kvCacheType, resident, kvOffload, executionMode)}
            disabled={resident === null}
            control={
              <Select
                label="KV cache precision"
                size="sm"
                disabled={resident === null}
                value={kvCacheType}
                options={KV_CACHE_CHOICES.map((choice) => ({
                  value: choice.value,
                  label: choice.label,
                }))}
                onValueChange={(next) => {
                  if (resident === null) return;
                  saveLocalModels(
                    models.map((model) =>
                      model.id === resident.id ? { ...model, kv_cache_type: next } : model,
                    ),
                  );
                }}
              />
            }
          />
          <SettingRow
            title="Offload KV cache to GPU memory"
            description={
              resident === null
                ? "No local model is configured."
                : executionMode === "cpu"
                  ? "Nothing to offload while this model runs on the CPU."
                  : kvOffload
                    ? "Context lives in VRAM — llama.cpp's default, and the faster one for multi-turn chat. Turn off to keep the layers on the card and the cache in system RAM."
                    : "Context lives in system RAM (--no-kv-offload). Slower per turn, but it is what lets a model whose weights fit the card run a context that would not."
            }
            disabled={resident === null || executionMode === "cpu"}
            control={
              <Toggle
                checked={executionMode === "cpu" ? false : kvOffload}
                disabled={resident === null || executionMode === "cpu"}
                title={
                  resident === null
                    ? "Add a GGUF model first."
                    : executionMode === "cpu"
                      ? "CPU mode allocates no accelerator, so there is no VRAM to hold a cache in."
                      : "Passes --no-kv-offload to llama-server on the next load."
                }
                aria-label="Offload KV cache to GPU memory"
                onCheckedChange={(on) => {
                  if (resident === null) return;
                  saveLocalModels(
                    models.map((model) =>
                      model.id === resident.id ? { ...model, kv_offload: on } : model,
                    ),
                  );
                }}
              />
            }
          />
        </SettingsCard>
        {engine.error === null ? null : <WarnStrip message={engine.error} />}
      </Section>

      <TwoCol>
        <Section title="Resource monitor">
          <SettingsCard>
            <MonitorRow
              label="RAM"
              text={memoryText(stats.ram)}
              fraction={fractionOf(stats.ram)}
              kind="ram"
            />
            <MonitorRow
              label="VRAM"
              text={memoryText(stats.vram)}
              fraction={fractionOf(stats.vram)}
              kind="vram"
            />
            <MonitorRow
              label="CPU"
              text={stats.cpu === null ? null : `${stats.cpu.percent.toFixed(2)} %`}
              fraction={stats.cpu === null ? null : stats.cpu.percent / 100}
              kind="cpu"
            />
          </SettingsCard>
        </Section>
        <Section title="Guardrails">
          <SettingsCard>
            <SettingRow
              title="Model loading guardrails"
              description="Blocks loads that would exceed available memory. Always on — local_model_hardware_fit runs before every load."
              control={
                <Toggle
                  checked
                  disabled
                  title="The fit check is not optional: a load that exceeds VRAM fails in the engine rather than degrading."
                  aria-label="Model loading guardrails"
                />
              }
            />
            <SettingRow
              title="GPU temperature"
              description={
                stats.gpu === null
                  ? "No hwmon node was readable — normal off Linux, where the die temperature is not in sysfs."
                  : `Hottest card, live from /sys/class/drm/card*/device/hwmon. ${
                      stats.gpu.tempC >= 90
                        ? "Above 90 °C the card is thermal-throttling."
                        : "Sampled with the meters above."
                    }`
              }
              control={
                stats.gpu === null ? (
                  <span className="font-mono text-[11px] text-text-3">{MISSING}</span>
                ) : (
                  <Pill size="sm" tone={stats.gpu.tempC >= 90 ? "del" : stats.gpu.tempC >= 80 ? "warn" : "add"}>
                    {`${stats.gpu.tempC.toFixed(0)} °C`}
                  </Pill>
                )
              }
            />
            <SettingRow
              title="Fall back to CPU on OOM"
              description="llama-server's own behaviour when an offload does not fit; it takes no flag from here."
              disabled
              control={
                <Toggle
                  checked
                  disabled
                  title="The supervisor reports the offload it achieved (n_gpu_layers), which is how a partial fallback is already visible."
                  aria-label="Fall back to CPU on OOM"
                />
              }
            />
          </SettingsCard>
        </Section>
      </TwoCol>
    </SettingsPage>
  );
}

/**
 * The layer-limit row's second line, in the model's own depth where it is known.
 *
 * The percentage is the number that was missing: a user setting 48 layers had no way to see whether
 * that was most of the model or a third of it, and the fit check was answering the same question with a
 * constant divisor that matched no real model.
 */
function layerLimitDescription(
  resident: LocalModel | null,
  mode: "cpu" | "hybrid" | "gpu",
  depth: number | null,
): string {
  if (resident === null) return "No local model is configured.";
  if (mode === "cpu") return "Fixed at zero while CPU mode disables every accelerator device.";
  if (mode === "gpu") {
    return depth === null
      ? "Fixed at 99, llama.cpp's request to offload every supported layer."
      : `Fixed at 99 — llama.cpp's "all of them", which on this ${String(depth)}-block model means ${String(depth)}.`;
  }
  const layers = Math.min(resident.n_gpu_layers ?? DEFAULT_N_GPU_LAYERS, depth ?? 98);
  if (depth === null) {
    return `Choose how many layers of ${resident.name} use VRAM. This model's depth could not be read from its header, so the limit falls back to 98.`;
  }
  const share = ((layers / depth) * 100).toFixed(0);
  return `${String(layers)} of ${resident.name}'s ${String(depth)} blocks on the card — about ${share} % of the weights. The rest stay in system RAM.`;
}

/**
 * What the MoE slider is doing, in the numbers the header supplies.
 *
 * Names the routed fraction because it is the reason this trade is cheap: on a model with 64 experts
 * of which 8 run per token, the experts are most of the weights and a small share of the work, so
 * hosting them in RAM costs far less throughput than hosting attention there would. Spilling whole
 * layers with `-ngl` instead drags each layer's KV cache to host RAM with it — upstream measured that
 * direction at 3.24 t/s against 71.63 t/s for moving weights alone.
 */
function moeDescription(
  header: GgufMetadata | null,
  nCpuMoe: number,
  layers: number,
  mode: "cpu" | "hybrid" | "gpu",
): string {
  const experts = header?.expert_count;
  const routed = header?.expert_used_count;
  const shape =
    experts === null || experts === undefined
      ? "A Mixture-of-Experts model"
      : routed === null || routed === undefined
        ? `${String(experts)} experts per layer`
        : `${String(routed)} of ${String(experts)} experts run per token`;

  if (mode === "cpu") {
    return `${shape}. Nothing is on the card in CPU mode, so there is no placement to choose.`;
  }
  if (nCpuMoe === 0) {
    return `${shape} — every expert is on the card, llama.cpp's default. Move layers here to free VRAM for context without spilling attention.`;
  }
  if (nCpuMoe >= layers) {
    return `${shape}. Every layer's experts are in system RAM (--n-cpu-moe ${String(layers)}); attention and the shared tensors stay on the card. Applies on the next load.`;
  }
  return `${shape}. The first ${String(nCpuMoe)} of ${String(layers)} layers keep their experts in system RAM. Applies on the next load.`;
}

/**
 * What the KV precision setting buys, and the one caveat it carries.
 *
 * Quantised V generally needs flash attention in llama.cpp; without it the load either refuses the
 * type or falls back, so the row says so rather than letting a user wonder why nothing changed.
 */
function kvCacheDescription(
  kind: string,
  resident: LocalModel | null,
  kvOffload: boolean,
  mode: "cpu" | "hybrid" | "gpu",
): string {
  if (resident === null) return "No local model is configured.";
  const choice = KV_CACHE_CHOICES.find((c) => c.value === kind);
  const where = mode === "cpu" || !kvOffload ? "system RAM" : "VRAM";
  if (choice === undefined || choice.halves === 1) {
    return `Full-precision context in ${where} — llama.cpp's default. A smaller type is the cheapest way to buy window: it is the only setting here that grows context without touching the weights.`;
  }
  const flash = resident.flash_attn === true
    ? ""
    : " Flash attention is on auto rather than pinned on; llama.cpp needs it to quantise the V half, so it decides per backend — pin it on in Settings → Models if this falls back to f16.";
  return `Roughly 1/${String(choice.halves)} the context memory in ${where}, for a quality cost most users cannot measure. Applies on the next load.${flash}`;
}

/** `11.98 GB`, or `—` for a reading the probe does not have. */
function formatGb(value: number | null | undefined): string {
  return value === null || value === undefined ? MISSING : `${value.toFixed(2)} GB`;
}

/** `card1 · amd · amdgpu` — the node, then the two fields that decide the runtime. */
function cardTitle(card: GpuCard): string {
  return [`card${String(card.index)}`, card.vendor, card.driver]
    .filter((part): part is string => typeof part === "string" && part.length > 0)
    .join(" · ");
}

/**
 * What this card is, relative to the others — which is the fact a per-card list exists to give.
 *
 * The largest card is the one the VRAM row and the fit check are about; a card far below it is the one
 * llama.cpp will still offload to unless the default narrows it, and saying which is which here is what
 * makes the toggle below make sense.
 */
function cardLine(card: GpuCard, profile: HardwareProfile | null): string {
  const cards = profile?.gpus ?? [];
  if (card.memory_gb === null) {
    return "This driver publishes no VRAM total — normal for i915, xe and the proprietary NVIDIA driver, so the figure is unread rather than zero.";
  }
  const largest = Math.max(...cards.map((entry) => entry.memory_gb ?? 0));
  if (cards.length === 1) {
    return "The only card read, so this is the VRAM the memory row and the fit check are about.";
  }
  if (card.memory_gb >= largest) {
    return "The largest card read — the VRAM the memory row above and the model-fit check are measured against.";
  }
  const share = (card.memory_gb / largest) * 100;
  return `${share.toFixed(0)} % of the largest card's VRAM. llama.cpp enumerates it too, so an unrestricted offload puts a share of the weights here.`;
}

/** Why some device toggles start off, in the words the threshold justifies. */
function defaultHint(devices: readonly EngineDevice[]): string {
  const kept = defaultDeviceNames(devices);
  if (kept.length === devices.length) {
    return "llama.cpp offloads to every device unless told otherwise, and device 0 is not always the biggest card — turn the small one off to keep the model on one GPU.";
  }
  const dropped = devices.filter((device) => !kept.includes(device.name)).map((d) => d.name);
  return `${dropped.join(", ")} ${dropped.length === 1 ? "is" : "are"} off by default: too small a share of the biggest card to hold layers, and llama.cpp would otherwise split onto ${dropped.length === 1 ? "it" : "them"}. Turn ${dropped.length === 1 ? "it" : "them"} on to override.`;
}

function MonitorRow({

  label,
  text,
  fraction,
  kind,
}: {
  label: string;
  text: string | null;
  fraction: number | null;
  kind: "ram" | "vram" | "cpu";
}) {
  return (
    <SettingRow
      title={label}
      control={
        <>
          <span className="font-mono text-[11px] text-text-1">{text ?? MISSING}</span>
          <Meter value={fraction ?? 0} kind={kind} width={118} />
        </>
      }
    />
  );
}

/**
 * The CPU row's second line: what was read, then what is still missing and why.
 *
 * `cpu_cores` and `cpu_threads` are separate readings because `sysinfo` reports them separately and an
 * SMT machine's two figures differ — collapsing them would turn "8 cores · 16 lanes" into a number that
 * is wrong whichever one it names. Equal counts print once.
 */
function cpuLine(profile: HardwareProfile | null): string {
  if (profile === null) {
    return `The probe did not answer — the counts and the model name are ${MISSING} rather than assumed.`;
  }
  const cores = profile.cpu_cores;
  const lanes = profile.cpu_threads;
  const counts =
    lanes === null
      ? `count ${MISSING}`
      : cores === null || cores === lanes
        ? `${String(lanes)} threads`
        : `${String(cores)} cores · ${String(lanes)} threads`;
  return `${counts}. Vector-extension flags (AVX2, AVX-512) are in neither DRM sysfs nor sysinfo, so they stay unreported.`;
}

/** "amd · amdgpu" — the two fields that decide the runtime, from the card the VRAM figure came from. */
function gpuTitle(profile: HardwareProfile | null): string {
  const read = [profile?.gpu_vendor, profile?.gpu_driver].filter(
    (part): part is string => typeof part === "string" && part.length > 0,
  );
  return read.length === 0 ? MISSING : read.join(" · ");
}

/** Why there is one row, in the words the count justifies. */
function gpuLine(profile: HardwareProfile | null): string {
  const count = profile?.gpu_count ?? 0;
  if (count === 0) {
    return "No DRM card was read, so there is nothing here to identify or order.";
  }
  const shared =
    "The vendor and the bound driver come from the same card as the VRAM figure; the marketing name is not in DRM sysfs.";
  return count > 1
    ? `${String(count)} cards found — one row, because the probe reports the largest card's VRAM and no per-card list to order. ${shared}`
    : shared;
}

function memoryText(stat: { usedGb: number; totalGb: number } | null): string | null {
  return stat === null ? null : `${stat.usedGb.toFixed(2)} GB / ${stat.totalGb.toFixed(2)} GB`;
}

function fractionOf(stat: { usedGb: number; totalGb: number } | null): number | null {
  return stat === null || stat.totalGb === 0 ? null : stat.usedGb / stat.totalGb;
}

function useLocalModels() {
  const [models, setModels] = useState(loadLocalModels);
  useEffect(() => subscribeLocalModels(() => setModels(loadLocalModels())), []);
  return models;
}

/**
 * The resident model's GGUF header — read once per *file*, not per setting change.
 *
 * Keyed on the path rather than the record: the layer count and the expert count are properties of
 * the file on disk, so dragging a slider must not re-read a 9 GB model's header. `null` outside the
 * desktop shell and for a header that would not parse, which is what hides the MoE control rather
 * than showing one that cannot be honoured.
 */
function useGgufHeader(resident: LocalModel | null): GgufMetadata | null {
  const [header, setHeader] = useState<GgufMetadata | null>(null);
  const path = resident?.path ?? null;

  useEffect(() => {
    if (path === null) {
      setHeader(null);
      return;
    }
    let live = true;
    void ggufMetadata(path)
      .then((next) => {
        if (live) setHeader(next);
      })
      .catch(() => {
        // A header that will not parse is not an error the user can act on here — the load itself
        // reports a bad file. Absent means the MoE control stays hidden.
        if (live) setHeader(null);
      });
    return () => {
      live = false;
    };
  }, [path]);

  return header;
}

/**
 * Desktop_Core's fit verdict for the resident model at the layer count now selected.
 *
 * Re-asked on every change to that count, because the count is the question: the same model against the
 * same machine is `exceeds` at 99 layers and `fits` at 48, and a stale verdict beside a slider the user
 * is dragging is worse than none. `null` outside the desktop shell, where there is no probe to ask.
 */
function useModelFit(resident: LocalModel | null, nGpuLayers: number): HardwareFit | null {
  const [fit, setFit] = useState<HardwareFit | null>(null);
  const path = resident?.path ?? null;

  useEffect(() => {
    if (path === null) {
      setFit(null);
      return;
    }
    let live = true;
    void localModelFit({ path, n_gpu_layers: nGpuLayers }).then((next) => {
      if (live) setFit(next);
    });
    return () => {
      live = false;
    };
  }, [path, nGpuLayers]);

  return fit;
}

/**
 * What the engine that would load next can offload to.
 *
 * One call on mount, not a subscription: the device list changes when a build is installed or selected
 * on the Runtime page, which closes this popup on the way. `error` carries the probe's own message
 * rather than collapsing to an empty list — "the selected engine is gone" and "this build has no GPU
 * backend" need different actions from the user.
 */
function useEngineDevices(): {
  devices: EngineDevice[];
  error: string | null;
  note: string;
} {
  const [devices, setDevices] = useState<EngineDevice[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let live = true;
    llamacppDevices()
      .then((next) => {
        if (live) setDevices(next);
      })
      .catch((cause: unknown) => {
        if (live) setError(cause instanceof Error ? cause.message : String(cause));
      });
    return () => {
      live = false;
    };
  }, []);

  return {
    devices: devices ?? [],
    error,
    note:
      error !== null
        ? "The engine could not be asked which devices it has."
        : devices === null
          ? "Devices are Desktop_Core's to enumerate; this build is running outside the desktop shell."
          : "This llama-server build reports no GPU devices. The bundled build is CPU-only off macOS — install a Vulkan, ROCm or CUDA build in Settings → Runtime to get any.",
  };
}

/** `12288 MiB` → `12.00 GB`; the page's other memory figures are in GB and one unit is enough. */
function mib(value: number | null): string {
  return value === null ? MISSING : `${(value / 1024).toFixed(2)} GB`;
}

/** Would turning `name` off leave the model with no accelerator at all? */
function isLastEnabled(
  devices: string | undefined,
  all: readonly EngineDevice[],
  name: string,
): boolean {
  const on = enabledDeviceNames(devices, all);
  return on.length === 1 && on[0] === name;
}

function deviceLine(
  device: EngineDevice,
  resident: LocalModel | null,
  mode: "cpu" | "hybrid" | "gpu",
  all: readonly EngineDevice[],
): string {
  const free = device.free_mib === null ? null : `${mib(device.free_mib)} free`;
  const head = [free].filter((part): part is string => part !== null);
  if (resident === null) return [...head, "No local model is configured."].join(" · ");
  if (mode === "cpu") {
    return [...head, "Unused while this model runs on the CPU."].join(" · ");
  }
  return [
    ...head,
    deviceEnabled(resident.devices, all, device.name)
      ? `${resident.name} may offload here.`
      : `Excluded from ${resident.name}'s offload.`,
    "Applies on the next load.",
  ].join(" · ");
}

function deviceToggleTitle(
  resident: LocalModel | null,
  all: readonly EngineDevice[],
  name: string,
  mode: "cpu" | "hybrid" | "gpu",
): string {
  if (resident === null) return "Add a GGUF model before choosing which cards it uses.";
  if (mode === "cpu") return "CPU mode allocates no accelerator at all (--device none).";
  if (isLastEnabled(resident.devices, all, name)) {
    return "The last device stays on — pick CPU above to run without a GPU.";
  }
  return `Adds or removes ${name} from this model's --device list.`;
}
