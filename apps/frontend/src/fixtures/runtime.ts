import type { Connections, EditorStatus, RamStat, RuntimeStats, VramStat } from "@/shell/runtime";

/* The numbers 01-shell.md §1.2 draws. Every one is quoted from the brief, so a
 * screenshot of the shell is comparable to `new_disgn/png/38-resource-panel.png`
 * pixel for pixel.
 *
 * ## Which of these a real machine could supply today
 *
 * The gateway's `GET /v1/hardware/stream` (see `services/gateway/.../
 * hardware_probe.py`) reads six fields: cpu percent, RAM used/total, VRAM
 * used/total, tokens/sec. Those are marked REAL below.
 *
 * Everything else is marked FIXTURE and has no producer anywhere in the repo —
 * not in Rust, not in the gateway. Wiring the panel to the real probe therefore
 * lights up two of its three blocks and leaves the utilisation block and the
 * VRAM breakdown drawing these constants. `HardwareProfile` needs four new
 * fields (gpu_name, gpu_util, gpu_temp, cpu_cores) before that block is honest;
 * until then the panel is showing a design, and this comment is the only thing
 * that says so.
 */

const RAM: RamStat = {
  usedGb: 18.9, // REAL — ram_used_gb
  totalGb: 32.0, // REAL — ram_total_gb
  // FIXTURE — "ZOC 6.2 GB · models 4.1 GB · other 8.6 GB". Sums to usedGb.
  zocGb: 6.2,
  modelsGb: 4.1,
  otherGb: 8.6,
};

const VRAM: VramStat = {
  usedGb: 11.4, // REAL — gpu_vram_used_mb / 1024
  totalGb: 24.0, // REAL — gpu_vram_total_mb / 1024
  gpuName: "RTX 4090", // FIXTURE
  // FIXTURE — the stacked bar. 8.1 + 1.8 + 1.5 = 11.4, leaving 12.6 free.
  modelWeightsGb: 8.1,
  kvCacheGb: 1.8,
  otherAppsGb: 1.5,
};

export const STATS: RuntimeStats = {
  ram: RAM,
  vram: VRAM,
  cpu: {
    percent: 34, // REAL — cpu_percent
    cores: 16, // FIXTURE — "CPU · 16 cores"
  },
  gpu: {
    utilPercent: 78, // FIXTURE
    tempC: 62, // FIXTURE
  },
  model: {
    // FIXTURE here, but real via `llamacpp://status` — the pool publishes the
    // resident model. Wired when the model slice lands.
    name: "qwen3-coder-30b",
    quant: "Q4_K_M",
  },
};

/** §1.2's ConnectionsPanel, in its drawn state: "8 of 10 online". */
export const CONNECTIONS: Connections = {
  state: "connected",
  groups: [
    {
      id: "runtime",
      label: "Runtime",
      rows: [
        {
          id: "llamacpp",
          name: "llama.cpp · 127.0.0.1:8081",
          meta: "3 ms",
          tone: "add",
          online: true,
        },
      ],
    },
    {
      id: "providers",
      label: "Providers",
      rows: [
        { id: "anthropic", name: "Anthropic", meta: "112 ms", tone: "add", online: true },
        { id: "openai", name: "OpenAI", meta: "138 ms", tone: "add", online: true },
        {
          id: "google",
          name: "Google Gemini",
          meta: "key needed",
          tone: "warn",
          // Not a failure with a last error — the row's action is Settings →
          // Providers, so it carries no `error` and offers no Retry.
          online: false,
        },
        { id: "custom", name: "Custom · ollama:11434", meta: "2 ms", tone: "add", online: true },
      ],
    },
    {
      id: "mcp",
      label: "MCP servers",
      rows: [
        { id: "filesystem", name: "filesystem", meta: "12 tools", tone: "add", online: true },
        { id: "git", name: "git", meta: "8 tools", tone: "add", online: true },
        {
          id: "postgres",
          name: "postgres",
          meta: "handshake failed",
          tone: "del",
          online: false,
          error:
            "postgres: initialize timed out after 10s\n  spawn: npx -y @modelcontextprotocol/server-postgres",
        },
        { id: "fetch", name: "fetch", meta: "3 tools", tone: "add", online: true },
        {
          id: "playwright",
          name: "playwright",
          meta: "starting…",
          tone: "warn",
          // Transient, not down: it counts as online so the head reads 8 of 10.
          online: true,
        },
      ],
    },
  ],
};

/** Status-bar items 7–9. FIXTURE, though git and diagnostics both have commands. */
/**
 * The editor context §1.2 draws, for the dev shell page only.
 *
 * The `problems: 2, errors: 0` that used to be here were the shell's *seed*, so every real machine drew
 * two problems that existed in no file. Diagnostics are `shell/problems-store.ts`'s now and this fixture
 * no longer carries them — it exists to give `#/dev/shell` a populated strip to look at.
 */
export const EDITOR_STATUS: EditorStatus = {
  branch: "zoc/fix-stream-tail",
  encoding: "UTF-8",
  language: "TypeScript",
};

/** The degraded states §1.2's acceptance list demands a snapshot of. */
export const STATS_NO_MODEL: RuntimeStats = { ...STATS, model: null };

export const STATS_VRAM_WARN: RuntimeStats = {
  ...STATS,
  // 21.0 / 24.0 = 87.5% — over the 85% warn line, under the 95% critical one.
  vram: { ...VRAM, usedGb: 21.0, modelWeightsGb: 17.7 },
};

export const STATS_VRAM_CRITICAL: RuntimeStats = {
  ...STATS,
  // 23.2 / 24.0 = 96.7%, which also raises the composer's "VRAM nearly full" hint.
  vram: { ...VRAM, usedGb: 23.2, modelWeightsGb: 19.9 },
};

export const STATS_GPU_HOT: RuntimeStats = {
  ...STATS,
  gpu: { utilPercent: 99, tempC: 84 },
};

/** No probe at all — every meter must draw its "—" state rather than a zeroed bar. */
export const STATS_UNAVAILABLE: RuntimeStats = {
  ram: null,
  vram: null,
  cpu: null,
  gpu: null,
  model: null,
};

export const CONNECTIONS_OFFLINE: Connections = {
  state: "offline",
  groups: CONNECTIONS.groups.map((g) => ({
    ...g,
    rows: g.rows.map((r) => ({
      ...r,
      tone: "del" as const,
      online: false,
      meta: "unreachable",
      error: "No route to host.",
    })),
  })),
};
