/**
 * Typed wrappers around the Tauri commands exposed by the desktop shell.
 *
 * Argument names and return shapes here MUST match the Rust command
 * signatures in apps/desktop/src/*.rs verbatim — Tauri serializes args by
 * field name, so a mismatch silently degrades to "command not found" or
 * deserialization errors at runtime.
 *
 * In a pure-browser dev preview (no Tauri runtime) every call resolves to
 * a safe noop / mock value. We never throw — UI surfaces should gracefully
 * degrade when running outside the shell.
 */

export interface AgentStatus {
  port: number | null;
  running: boolean;
  restarts: number;
  last_error: string | null;
  /** Lifecycle phase from the Rust supervisor (§11.1). */
  status?: "starting" | "running" | "crashed" | "stopped";
  /** Absolute path of the crash report for the latest crash, if any. */
  crash_report?: string | null;
}

/** Mirrors Rust `sidecar::CrashReport` plus the file it was read from. */
export interface CrashReport {
  timestamp: string;
  exit_code: number | null;
  reason: string;
  last_log_lines: string[];
  rust_version: string;
  app_version: string;
  os_info: string;
  file?: string;
  path?: string;
}

/** Mirrors Rust `llama_server::LlamaServerStatus`. */
export interface LlamaCppStatus {
  running: boolean;
  /**
   * R3.9 — exactly one of stopped | starting | ready | error. Optional here so
   * the mirror stays compatible with a Desktop_Shell that has not yet been
   * rebuilt with the four-state supervisor; consumers fall back to `running`.
   */
  state?: "stopped" | "starting" | "ready" | "error";
  host: string | null;
  port: number | null;
  base_url: string | null;
  inference_verified?: boolean;
  loaded_model_id: string | null;
  /** Trusted per-model readiness; a secondary resident must use its own endpoint. */
  resident_models?: Array<{
    model_id: string;
    base_url: string | null;
    state: "stopped" | "starting" | "ready" | "error";
    running: boolean;
    inference_verified?: boolean;
  }>;
  loaded_model_path: string | null;
  /**
   * The offload the engine performed — not the count that was requested.
   *
   * A `llama-server` built without a GPU backend accepts `-ngl`, warns once, and
   * keeps every layer in system memory; the supervisor reports `0` for that load
   * and sets `gpu_offload_unsupported`. Reading this as "what was asked for" is
   * what let the picker mark a model resident in VRAM while it was in RAM.
   */
  n_gpu_layers: number | null;
  n_ctx: number | null;
  n_threads: number | null;
  n_batch: number | null;
  temperature: number | null;
  top_p: number | null;
  top_k: number | null;
  repeat_penalty: number | null;
  max_tokens: number | null;
  flash_attn: boolean | null;
  /**
   * This `llama-server` build cannot offload to a GPU at all — it said so on
   * stderr. Optional for the same reason as `state`: an older shell does not
   * send it, and `undefined` there means "unknown", not "GPU works".
   */
  gpu_offload_unsupported?: boolean;
  /**
   * Which binary the last load resolved to, and where it is (R11.3).
   *
   * `installed` means the engine the user downloaded through Settings → Runtime; `bundled` is the
   * `externalBin` shipped with the app; `path` is a dev build's `llama-server`. Optional because a
   * shell that predates the engine registry does not send it — and because nothing has been resolved
   * before the first load.
   */
  binary_source?: "installed" | "bundled" | "path";
  binary_path?: string | null;
  /** R3.4 — trailing captured process output, populated on the error state. */
  log_tail?: string[];
  last_error: string | null;
}

/** Mirrors Rust `fs_commands::FileNode`. */
export interface FileNode {
  name: string;
  path: string;
  kind: "file" | "dir";
  children: FileNode[] | null;
}

export interface DesktopConfig {
  workspace_root: string | null;
  first_run_done: boolean;
  telemetry_opt_in: boolean;
  legacy_imported: boolean;
  /**
   * The Desktop_Core-owned local-model list (R13.6, task 22.1).
   *
   * Optional and read-only in practice: `desktop_config_set` ignores whatever a
   * caller sends here and carries the stored list across, so a config writer
   * cannot wipe the models by omitting them. Read it through `localModelsGet`
   * and write it through `localModelsSet`, which is the pair that owns it.
   */
  local_models?: unknown[];
  /**
   * May the model catalog reach Hugging Face? (doc/requirements.md R8.2)
   *
   * Defaults to `false` for the first release (design §11) — a "local-first"
   * app should not make its first outbound request because someone opened
   * Settings. Unlike `local_models`, this one **is** written through
   * `desktopConfigSet`: the Settings page is its only writer.
   */
  catalog_enabled?: boolean;
}

export interface LegacyDetection {
  present: boolean;
  path: string | null;
  session_count: number;
}

export interface LegacyImportResult {
  imported_sessions: number;
  imported_settings: boolean;
}

/** Mirrors Rust `patch::ApplyPatchResult`. */
export interface ApplyPatchResult {
  path: string;
  created: boolean;
  deleted: boolean;
  bytes_written: number;
}

/** One operation staged by Rust before an all-or-nothing commit. */
export type TransactionOperation =
  | { kind: "write"; path: string; content: string }
  | { kind: "delete"; path: string }
  | { kind: "patch"; path: string; unified_diff: string };

/** Mirrors Rust `patch::ApplyTransactionResult`. */
export interface ApplyTransactionResult {
  written: number;
  deleted: number;
  checkpoint: string | null;
  checkpoint_error: string | null;
}

// ── Local code provenance (ui-rebuild UR7) ────────────────────────────────

export interface ProvenanceFile {
  path: string;
  start_line: number;
  end_line: number;
  post_digest: string;
}

/** One append-only apply record persisted by Desktop_Core under the active workspace's `.zoc/`. */
export interface ProvenanceRecord {
  checkpoint_id: string;
  run_id: string;
  model_id: string;
  conversation_mode: "ask" | "plan" | "agent";
  prompt_hash: string;
  timestamp: string;
  transcript_uri: string;
  files: ProvenanceFile[];
  /** True when the recorded post-apply digest no longer matches the file on disk. */
  superseded: boolean;
}

export interface ProvenanceQuery {
  path: string;
  startLine?: number;
  endLine?: number;
}

export interface ProvenanceReport {
  path: string;
  records: number;
}

/** The central Desktop_Core network policy after settings and the environment are resolved. */
export interface OfflineStatus {
  enabled: boolean;
  enforced_by_env: boolean;
  allow_list: string[];
  blocked_categories: string[];
}

/** Metadata returned by Desktop_Core's guarded updater check. */
export interface DesktopUpdate {
  checkId: string;
  version: string;
  currentVersion: string;
  notes: string | null;
  date: string | null;
}

/** Payload emitted by the Rust watcher on `fs://changed`: a list of
 *  absolute paths that changed within the active debounce window. */
export type FsChangedPayload = string[];

type Invoke = <T>(cmd: string, args?: Record<string, unknown>) => Promise<T>;
type Listen = <T>(event: string, cb: (e: { payload: T }) => void) => Promise<() => void>;

interface TauriBindings {
  invoke: Invoke;
  listen: Listen;
}

let cached: TauriBindings | null | undefined;

async function bindings(): Promise<TauriBindings | null> {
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

export function isTauri(): boolean {
  return typeof window !== "undefined" && "__TAURI_INTERNALS__" in (window as object);
}

export const FIXED_BROWSER_WORKSPACE = "The browser uses the workspace selected when its gateway starts.";

export async function minimizeWindow(): Promise<void> {
  if (!isTauri()) return;
  try {
    const { getCurrentWindow } = await import("@tauri-apps/api/window");
    await getCurrentWindow().minimize();
  } catch {
    /* browser preview or window API unavailable */
  }
}

export async function toggleMaximizeWindow(): Promise<void> {
  if (!isTauri()) return;
  try {
    const { getCurrentWindow } = await import("@tauri-apps/api/window");
    const win = getCurrentWindow();
    if (await win.isMaximized()) await win.unmaximize();
    else await win.maximize();
  } catch {
    /* browser preview or window API unavailable */
  }
}

export async function closeWindow(): Promise<void> {
  if (!isTauri()) return;
  try {
    const { getCurrentWindow } = await import("@tauri-apps/api/window");
    await getCurrentWindow().close();
  } catch {
    /* browser preview or window API unavailable */
  }
}

async function callOrNull<T>(cmd: string, args?: Record<string, unknown>): Promise<T | null> {
  const b = await bindings();
  if (!b) return null;
  try {
    return await b.invoke<T>(cmd, args);
  } catch {
    return null;
  }
}

async function callOrThrow<T>(cmd: string, args?: Record<string, unknown>): Promise<T> {
  const b = await bindings();
  if (!b) throw new Error(`Tauri runtime unavailable for ${cmd}`);
  return b.invoke<T>(cmd, args);
}

export async function agentPort(): Promise<number | null> {
  return callOrNull<number>("agent_port");
}

export async function agentStatus(): Promise<AgentStatus | null> {
  return callOrNull<AgentStatus>("agent_status");
}

// ── Crash reporting & recovery (§11.1) ────────────────────────────────────

/** Persisted crash reports, newest first. Empty outside the desktop shell. */
export async function agentCrashReports(): Promise<CrashReport[]> {
  return (await callOrNull<CrashReport[]>("agent_crash_reports")) ?? [];
}

/** Delete every persisted crash report; returns how many were removed. */
export async function agentCrashReportsClear(): Promise<number> {
  return (await callOrNull<number>("agent_crash_reports_clear")) ?? 0;
}

/** Ask the supervisor to restart the sidecar now. */
export async function agentRestart(): Promise<void> {
  await callOrNull<void>("agent_restart");
}

export async function secretGet(key: string): Promise<string | null> {
  return callOrNull<string | null>("secret_get", { key });
}

export async function secretSet(key: string, value: string): Promise<void> {
  await callOrNull<void>("secret_set", { key, value });
}

export async function secretClear(key: string): Promise<void> {
  await callOrNull<void>("secret_clear", { key });
}

// ── Agent_Runtime (zoc-agent-chat-rebuild R3.4, R3.8, R13.6) ──────────────

/** Mirrors Rust `sidecar::RuntimeStatus`. */
export interface RuntimeStatus {
  port: number | null;
  running: boolean;
  restarts: number;
  last_error: string | null;
  status?: "starting" | "running" | "crashed" | "stopped";
  crash_report?: string | null;
}

/**
 * Mirrors Rust `sidecar::RuntimeEndpoint`.
 *
 * `token` is the per-launch bearer credential. It is withheld until the child is
 * actually running, so a `null` token with a `port` means "not ready yet" rather
 * than "unauthenticated runtime".
 */
export interface RuntimeEndpoint {
  port: number | null;
  token: string | null;
  status: "starting" | "running" | "crashed" | "stopped";
}

export async function agentRuntimeEndpoint(): Promise<RuntimeEndpoint | null> {
  return callOrNull<RuntimeEndpoint>("agent_runtime_endpoint");
}

export async function agentRuntimeStatus(): Promise<RuntimeStatus | null> {
  return callOrNull<RuntimeStatus>("agent_runtime_status");
}

/** Ask the supervisor to restart the Agent_Runtime now (R3.8). */
export async function runtimeRestart(): Promise<void> {
  await callOrNull<void>("runtime_restart");
}

export async function onRuntimeStatus(cb: (ev: RuntimeStatus) => void): Promise<() => void> {
  const b = await bindings();
  if (!b) return () => undefined;
  try {
    return await b.listen<RuntimeStatus>("runtime://status", (e) => cb(e.payload));
  } catch {
    return () => undefined;
  }
}

/** Mirrors Rust `hardware_fit::HardwareFit` (R13.6). */
export interface HardwareFit {
  state: "fits" | "tight" | "exceeds";
  reason: string;
  model_size_gb: number;
  required_gb: number;
  total_memory_gb: number | null;
  available_memory_gb: number | null;
  vram_gb: number | null;
  n_gpu_layers: number;
  gpu_bound: boolean;
}

/**
 * Probe whether a local GGUF will load on this machine (R13.6).
 *
 * Returns `null` outside the desktop shell rather than a synthetic verdict: the
 * model picker renders no fit chip at all in a browser preview, which is honest,
 * whereas a fabricated "fits" would be a claim about hardware we never saw.
 */
export async function localModelHardwareFit(
  model: string,
  nGpuLayers?: number,
): Promise<HardwareFit | null> {
  return callOrNull<HardwareFit>("local_model_hardware_fit", {
    model,
    nGpuLayers: nGpuLayers ?? 0,
  });
}

/** Mirrors Rust `hardware_probe::HardwareProfile` (03-onboarding.md §3.2). */
export interface HardwareProfile {
  gpu_memory_gb: number | null;
  system_memory_gb: number | null;
  available_memory_gb: number | null;
  /* Added to `crates/hardware-probe` because onboarding §3.2 promises "ZOC picked a runtime that matches
   * your GPU" and the probe could not answer which GPU: it returned a VRAM byte count and nothing else, so
   * the step recommended CUDA on every machine including an AMD one. All three GPU fields describe the same
   * DRM card the VRAM figure came from. */
  /** `"nvidia"`, `"amd"`, `"intel"`, or the raw PCI vendor id when unrecognised. */
  gpu_vendor: string | null;
  /** The bound kernel driver — `amdgpu`, `nvidia`, `i915`. Stronger than the vendor: `nouveau` is not CUDA. */
  gpu_driver: string | null;
  gpu_count: number | null;
  /**
   * Every DRM card the probe read, in `card0..cardN` order — the same order llama.cpp enumerates
   * devices in.
   *
   * The three scalar fields above describe *one* card, the largest. This is the list they were
   * collapsed from, and it exists because the collapse hides the card that breaks loads: a machine
   * with a 512 MB integrated GPU beside a 12 GB discrete one reports 12 GB and says nothing about the
   * small one, while `llama-server` enumerates both and offloads to both unless told otherwise.
   *
   * Empty outside Linux and on a machine with no readable DRM card, which is the same thing
   * `gpu_count: null` says — a `[]` here is not "no GPU", it is "nothing was read".
   */
  gpus: GpuCard[];
  cpu_model: string | null;
  cpu_threads: number | null;
  cpu_cores: number | null;
}

/** One DRM card, mirroring `hardware-probe`'s `GpuCard`. */
export interface GpuCard {
  /** The `N` in `cardN`, which is also the PCI order llama.cpp enumerates devices in. */
  index: number;
  vendor: string | null;
  driver: string | null;
  /**
   * `null` when the driver publishes no `mem_info_vram_total` node — normal for `i915`/`xe` and the
   * proprietary NVIDIA driver, so it means "not readable", never "no memory".
   */
  memory_gb: number | null;
}

/**
 * The machine's own figures, with no model in hand (§3.2's `probe_hardware`).
 *
 * `null` outside the desktop shell, and every field independently nullable inside
 * it, for the reason `localModelHardwareFit` gives: the probe's own convention is
 * that a missing reading is `None`, never `0.0`, so "no GPU" and "an undetectable
 * GPU" stay distinguishable all the way to the tile that renders `—`.
 */
export async function probeHardware(): Promise<HardwareProfile | null> {
  return callOrNull<HardwareProfile>("probe_hardware");
}

/** One preflight row (P3 item 18's `Check`). */
export interface PreflightCheck {
  id: string;
  name: string;
  outcome: "pass" | "warn" | "fail";
  /** What was found, in one sentence. */
  detail: string;
  /** What to do about it, when there is something. */
  remedy: string | null;
}

/** What Desktop_Core checked before the app claimed to be ready. */
export interface PreflightReport {
  /** False while any check failed. The shell states this rather than deciding it. */
  ready: boolean;
  checks: PreflightCheck[];
  at: string;
}

/**
 * Re-run the startup preflight: engine, loopback, data directory, disk, memory (P3 item 18).
 *
 * `null` outside the desktop shell, like every other probe here — a browser preview has no engine to
 * resolve and no home directory to write, so an invented report would be worse than none.
 */
export async function preflight(): Promise<PreflightReport | null> {
  return callOrNull<PreflightReport>("preflight");
}

// ── Web (non-Tauri) HTTP helpers ──────────────────────────────────────────
// These are used when running in a plain browser (Replit preview) instead of
// the Tauri desktop shell.  All paths passed from the store are the absolute
// paths returned by the backend's file-tree, so the backend's `safePath`
// helper accepts them directly.

async function webFsGet<T>(
  endpoint: string,
  params: Record<string, string> = {},
): Promise<T | null> {
  try {
    const qs = new URLSearchParams(params).toString();
    const url = `${endpoint}${qs ? "?" + qs : ""}`;
    const res = await fetch(url);
    if (!res.ok) return null;
    return (await res.json()) as T;
  } catch {
    return null;
  }
}

async function webFsPost<T>(endpoint: string, body: unknown): Promise<T | null> {
  try {
    const res = await fetch(endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    if (!res.ok) return null;
    return res.json() as Promise<T>;
  } catch {
    return null;
  }
}

/** Lists a directory tree rooted at `root`, recursive up to `depth`. */
export async function fsListDir(root: string, depth?: number): Promise<FileNode[]> {
  if (!isTauri()) {
    const tree = await webFsGet<FileNode[]>("/api/fs/list", {
      path: root,
      // The local browser gateway bounds recursive listings to six levels.
      depth: String(Math.min(depth ?? 4, 6)),
    });
    if (!Array.isArray(tree)) throw new Error("The browser gateway could not list this folder.");
    return tree;
  }
  return callOrThrow<FileNode[]>("fs_list_dir", { root, depth });
}

export async function fsReadText(path: string): Promise<string | null> {
  if (!isTauri()) {
    const data = await webFsGet<{ content: string }>("/api/fs/read", { path });
    return data?.content ?? null;
  }
  return callOrNull<string>("fs_read_text", { path });
}

/** A native, content-addressed UTF-8 document snapshot for the human editor. */
export interface WorkspaceDocument {
  path: string;
  content: string;
  hash: string;
}

export type WorkspaceDocumentSaveResult =
  | { status: "saved"; document: WorkspaceDocument }
  | { status: "conflict"; document: WorkspaceDocument | null };

export interface ExecutionSandboxStatus {
  supported: boolean;
  backend: "bubblewrap" | null;
  reason: string | null;
  filesystem_isolated: boolean;
  network_isolated: boolean;
}

export async function executionSandboxStatus(refresh = false): Promise<ExecutionSandboxStatus> {
  return callOrThrow<ExecutionSandboxStatus>("execution_sandbox_status", { refresh });
}

export async function workspaceReadDocument(
  path: string,
  expectedWorkspaceRoot: string,
): Promise<WorkspaceDocument> {
  if (!isTauri()) {
    const workspace = await webFsGet<{ root: string }>("/api/workspace");
    if (workspace?.root !== expectedWorkspaceRoot) throw new Error(FIXED_BROWSER_WORKSPACE);
    const content = await fsReadText(path);
    if (content === null) throw new Error("The browser gateway could not read this file.");
    const bytes = new TextEncoder().encode(content);
    const digest = await crypto.subtle.digest("SHA-256", bytes);
    const hash = Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
    return { path, content, hash };
  }
  return callOrThrow<WorkspaceDocument>("workspace_read_document", { path, expectedWorkspaceRoot });
}

export async function workspaceSaveDocument(
  path: string,
  content: string,
  expectedHash: string,
  expectedWorkspaceRoot: string,
): Promise<WorkspaceDocumentSaveResult> {
  if (!isTauri()) throw new Error("Open Zoc Studio on desktop to edit and save this file.");
  return callOrThrow<WorkspaceDocumentSaveResult>("workspace_save_document", {
    path,
    content,
    expectedHash,
    expectedWorkspaceRoot,
  });
}

export async function fsWriteText(path: string, content: string): Promise<boolean> {
  if (!isTauri()) {
    const res = await webFsPost<{ ok: boolean }>("/api/fs/write", { path, content });
    return res?.ok ?? false;
  }
  const b = await bindings();
  if (!b) return false;
  try {
    await b.invoke<void>("fs_write_text", { path, content });
    return true;
  } catch {
    return false;
  }
}

/** Mirrors Rust `fs_commands::FileStat`. */
export interface FileStat {
  exists: boolean;
  is_dir: boolean;
  is_file: boolean;
  size: number;
  modified_ms: number | null;
}

export async function fsStat(path: string): Promise<FileStat | null> {
  if (!isTauri()) {
    return webFsGet<FileStat>("/api/fs/stat", { path });
  }
  return callOrNull<FileStat>("fs_stat", { path });
}

/** Create an empty file. Throws (with the Rust error string) on failure or
 *  outside the desktop runtime. Returns the created absolute path. */
export async function fsCreateFile(path: string): Promise<string> {
  if (!isTauri()) {
    const res = await webFsPost<{ ok: boolean; path: string }>("/api/fs/create", { path });
    if (!res?.ok) throw new Error(`Failed to create file: ${path}`);
    return res.path;
  }
  return callOrThrow<string>("fs_create_file", { path });
}

export async function fsCreateDir(path: string): Promise<string> {
  if (!isTauri()) {
    const res = await webFsPost<{ ok: boolean; path: string }>("/api/fs/mkdir", { path });
    if (!res?.ok) throw new Error(`Failed to create directory: ${path}`);
    return res.path;
  }
  return callOrThrow<string>("fs_create_dir", { path });
}

export async function fsRename(from: string, to: string): Promise<string> {
  if (!isTauri()) {
    const res = await webFsPost<{ ok: boolean; path: string }>("/api/fs/rename", { from, to });
    if (!res?.ok) throw new Error(`Failed to rename ${from} → ${to}`);
    return res.path;
  }
  return callOrThrow<string>("fs_rename", { from, to });
}

export async function fsMove(from: string, to: string): Promise<string> {
  if (!isTauri()) {
    const res = await webFsPost<{ ok: boolean; path: string }>("/api/fs/move", { from, to });
    if (!res?.ok) throw new Error(`Failed to move ${from} → ${to}`);
    return res.path;
  }
  return callOrThrow<string>("fs_move", { from, to });
}

export async function fsDelete(path: string): Promise<void> {
  if (!isTauri()) {
    const response = await fetch(`/api/fs/delete?path=${encodeURIComponent(path)}`, {
      method: "DELETE",
    });
    if (!response.ok) throw new Error(`Failed to delete: ${path}`);
    return;
  }
  await callOrThrow<void>("fs_delete", { path });
}

/** Duplicate a file/dir to a "… copy" sibling. Returns the new absolute path. */
export async function fsDuplicate(path: string): Promise<string> {
  if (!isTauri()) {
    const res = await webFsPost<{ ok: boolean; path: string }>("/api/fs/duplicate", { path });
    if (!res?.ok) throw new Error(`Failed to duplicate: ${path}`);
    return res.path;
  }
  return callOrThrow<string>("fs_duplicate", { path });
}

/** Reveal a path in the OS file manager (best-effort, no-op in web mode). */
export async function fsReveal(path: string): Promise<void> {
  if (!isTauri()) return; // No-op in browser
  await callOrThrow<void>("fs_reveal", { path });
}

// ── Workspace text search & replace (Phase 3) ─────────────────────────────
// Field names are snake_case to match the Rust `SearchOptions`/`ReplaceOptions`.

export interface SearchOptions {
  query: string;
  is_regex: boolean;
  case_sensitive: boolean;
  whole_word: boolean;
  includes: string[];
  excludes: string[];
  use_gitignore: boolean;
  max_results?: number;
}

export interface SearchLineMatch {
  line: number;
  column: number;
  end_column?: number;
  start: number;
  end: number;
  text: string;
}

export interface SearchFileMatches {
  file: string;
  matches: SearchLineMatch[];
}

export interface SearchResults {
  files: SearchFileMatches[];
  total: number;
  truncated: boolean;
}

export interface ReplaceOptions extends SearchOptions {
  replacement: string;
  paths?: string[] | null;
}

export interface LinePreview {
  line: number;
  before: string;
  after: string;
}

export interface FileReplace {
  file: string;
  replacements: number;
  previews: LinePreview[];
}

export interface ReplacedFile {
  file: string;
  replacements: number;
  original: string;
}

export interface ReplaceSummary {
  files: ReplacedFile[];
  total_replacements: number;
}

export async function fsSearch(
  options: SearchOptions,
  workspaceRoot?: string,
): Promise<SearchResults | null> {
  return callOrNull<SearchResults>("fs_search", { options, workspaceRoot });
}
export async function fsSearchPaths(
  options: SearchOptions,
  workspaceRoot: string,
): Promise<{ workspace_root: string; files: string[]; truncated: boolean }> {
  return callOrThrow("fs_search_paths", { options, workspaceRoot });
}
export type { WorkspaceReplacePreview, WorkspaceReplaceReceipt } from "@zoc-studio/shared-types";
export async function workspaceReplacePreview(
  options: ReplaceOptions,
  workspaceRoot: string,
): Promise<import("@zoc-studio/shared-types").WorkspaceReplacePreview> {
  return callOrThrow("workspace_replace_preview", { options, workspaceRoot });
}
export async function workspaceReplaceApply(args: {
  workspace_root: string;
  proposal_id: string;
  options: ReplaceOptions;
  match_ids: string[];
}): Promise<import("@zoc-studio/shared-types").WorkspaceReplaceReceipt> {
  return callOrThrow("workspace_replace_apply", { args });
}

export async function fsReplacePreview(_options: ReplaceOptions): Promise<FileReplace[] | null> {
  throw new Error("Use workspace Search to preview exact replacements before applying.");
}

export async function fsReplaceApply(_options: ReplaceOptions): Promise<ReplaceSummary> {
  throw new Error("Use workspace Search to apply selected matches from a verified preview.");
}

// ── Source control (Phase 4) ──────────────────────────────────────────────

export interface GitEntry {
  path: string;
  x: string;
  y: string;
  label: string;
}

export interface GitStatus {
  is_repo: boolean;
  branch: string | null;
  upstream: string | null;
  ahead: number;
  behind: number;
  staged: GitEntry[];
  unstaged: GitEntry[];
  untracked: GitEntry[];
  conflicts: GitEntry[];
}

export interface GitBranchInfo {
  name: string;
  current: boolean;
}

export interface GitCommit {
  hash: string;
  short: string;
  author: string;
  email: string;
  timestamp: number;
  subject: string;
}

export interface BlameLine {
  line: number;
  sha: string;
  author: string;
  summary: string;
}

export async function gitStatus(): Promise<GitStatus | null> {
  return callOrNull<GitStatus>("git_status", {});
}

export interface GitWorkspaceSnapshot {
  workspace_root: string;
  status: GitStatus;
  token: string;
  supported_actions: string[];
  branches: { name: string; current: boolean; head: string; checked_out: boolean }[];
  operation: string | null;
  conflict_files: GitConflictPreview[];
}
export interface GitConflictSide {
  present: boolean;
  digest: string;
  text: string | null;
  mode: string | null;
  unavailable_reason: string | null;
}
export interface GitConflictPreview {
  path: string;
  base: GitConflictSide;
  ours: GitConflictSide;
  theirs: GitConflictSide;
  working: GitConflictSide;
  unavailable_reason: string | null;
}
export type GitWorkspaceOperation =
  | "stage"
  | "unstage"
  | "discard"
  | "commit"
  | "branch-create"
  | "branch-switch"
  | "resolve"
  | "abort";
async function gitWorkspaceCommand<T>(command: string, args: Record<string, unknown>): Promise<T> {
  try {
    return await callOrThrow<T>(command, args);
  } catch (cause) {
    if (
      typeof cause === "object" &&
      cause !== null &&
      "kind" in cause &&
      cause.kind === "command-failed" &&
      "subcommand" in cause &&
      cause.subcommand === "workspace-git" &&
      "output" in cause &&
      typeof cause.output === "string"
    )
      throw new Error(cause.output);
    throw cause;
  }
}
export async function gitWorkspaceSnapshot(workspaceRoot: string): Promise<GitWorkspaceSnapshot> {
  return gitWorkspaceCommand<GitWorkspaceSnapshot>("git_workspace_snapshot", { workspaceRoot });
}
export async function gitWorkspaceAction(args: {
  workspace_root: string;
  expected_token: string;
  operation: GitWorkspaceOperation;
  paths: string[];
  message?: string;
  branch?: string;
  resolution?: "ours" | "theirs" | "manual";
  content?: string;
}): Promise<string> {
  return gitWorkspaceCommand<string>("git_workspace_action", { args });
}

export interface NativeCheckpoint {
  id: string;
  run_id: string;
  plan_id: string;
  created_at_ms: number;
  root: string;
  changes: { path: string; action: string; source_path?: string | null }[];
}
export interface NativeCheckpointPreview {
  checkpoint: NativeCheckpoint;
  token: string;
  paths: {
    path: string;
    current_digest: string;
    restored_digest: string;
    current_text?: string | null;
    restored_text?: string | null;
  }[];
}
export async function workspaceCheckpoints(workspaceRoot: string): Promise<NativeCheckpoint[]> {
  return callOrThrow<NativeCheckpoint[]>("workspace_checkpoints", { workspaceRoot });
}
export async function workspaceCheckpointPreview(
  workspaceRoot: string,
  checkpointId: string,
): Promise<NativeCheckpointPreview> {
  return callOrThrow<NativeCheckpointPreview>("workspace_checkpoint_preview", {
    workspaceRoot,
    checkpointId,
  });
}
export async function workspaceRollback(
  workspaceRoot: string,
  preview: NativeCheckpointPreview,
): Promise<{ checkpoint_id: string; restored_files: number; restored_paths: number }> {
  return callOrThrow("workspace_rollback", {
    args: {
      checkpoint_id: preview.checkpoint.id,
      workspace_root: workspaceRoot,
      preview_token: preview.token,
    },
  });
}

export interface WorktreeReviewPreview {
  workspace_root: string;
  run_id: string;
  proposal_id: string;
  files: {
    path: string;
    action: "create" | "modify" | "delete";
    base_digest: string;
    main_digest: string;
    worktree_digest: string;
    unavailable_reason: string | null;
    hunks: { id: string; patch: string }[];
  }[];
}
export interface WorktreeReviewReceipt {
  proposal_id: string;
  checkpoint_id: string;
  applied_paths: string[];
}
async function worktreeReviewCommand<T>(
  command: string,
  args: Record<string, unknown>,
): Promise<T> {
  try {
    return await callOrThrow<T>(command, args);
  } catch (cause) {
    if (
      typeof cause === "object" &&
      cause !== null &&
      "kind" in cause &&
      cause.kind === "command-failed" &&
      "subcommand" in cause &&
      cause.subcommand === "worktree-review" &&
      "output" in cause &&
      typeof cause.output === "string"
    )
      throw new Error(cause.output);
    throw cause;
  }
}
export async function worktreeReviewPreview(
  workspaceRoot: string,
  runId: string,
): Promise<WorktreeReviewPreview> {
  return worktreeReviewCommand("worktree_review_preview", { workspaceRoot, runId });
}
export async function worktreeReviewApply(
  preview: WorktreeReviewPreview,
  hunkIds: string[],
): Promise<WorktreeReviewReceipt> {
  return worktreeReviewCommand("worktree_review_apply", {
    args: {
      workspace_root: preview.workspace_root,
      run_id: preview.run_id,
      proposal_id: preview.proposal_id,
      hunk_ids: hunkIds,
    },
  });
}

export async function gitDiff(path: string, staged: boolean): Promise<string> {
  return (await callOrNull<string>("git_diff", { path, staged })) ?? "";
}

export async function gitStage(paths: string[]): Promise<void> {
  await callOrThrow<void>("git_stage", { paths });
}

export async function gitUnstage(paths: string[]): Promise<void> {
  await callOrThrow<void>("git_unstage", { paths });
}

export async function gitDiscard(paths: string[]): Promise<void> {
  await callOrThrow<void>("git_discard", { paths });
}

export async function gitCommit(message: string): Promise<string> {
  return callOrThrow<string>("git_commit", { message });
}

export async function gitCheckpointCommit(_message: string): Promise<string> {
  throw new Error(
    "Use filesystem checkpoints for recovery and the Git panel for reviewed commits.",
  );
}

export async function gitBranches(): Promise<GitBranchInfo[]> {
  return (await callOrNull<GitBranchInfo[]>("git_branches", {})) ?? [];
}

export async function gitCheckout(_branch: string): Promise<void> {
  throw new Error("Refresh the Git panel and confirm a local branch switch.");
}

export async function gitCreateBranch(_name: string): Promise<void> {
  throw new Error(
    "Refresh the Git panel and create a local branch from the reviewed current commit.",
  );
}

export async function gitPull(): Promise<string> {
  return callOrThrow<string>("git_pull", {});
}

export async function gitPush(): Promise<string> {
  return callOrThrow<string>("git_push", {});
}

export async function gitLog(limit?: number): Promise<GitCommit[]> {
  return (await callOrNull<GitCommit[]>("git_log", { limit })) ?? [];
}

export async function gitConflicts(): Promise<string[]> {
  return (await callOrNull<string[]>("git_conflicts", {})) ?? [];
}

export async function gitBlame(path: string): Promise<BlameLine[]> {
  return (await callOrNull<BlameLine[]>("git_blame", { path })) ?? [];
}

// ── Isolated Runs (ui-rebuild UR9.3, UR9.4, UR9.7) ────────────────────────

/** One isolated Run's checkout, as `worktree_create` reports it. */
export interface Isolation {
  runId: string;
  root: string;
  branch: string | null;
  base: string | null;
  isolated: boolean;
  reason: string | null;
}

/**
 * What merging an isolated Run back did — or refused to do.
 *
 * `staged` is deliberately not `committed`: the review ends with the change in the
 * index and the commit message still the user's to write. `conflicts` names the paths
 * and means the merge was aborted, so the main checkout is exactly as it was (UR9.7).
 */
export type MergeOutcome =
  | { outcome: "nothing" }
  | { outcome: "staged"; paths: string[] }
  | { outcome: "conflicts"; paths: string[] };

/** Retained compatibility error: previews must remain read-only and include reviewed hashes. */
export async function worktreeDiff(_runId: string): Promise<string> {
  throw new Error(
    "Use Review isolated edits for main workspace to inspect immutable selected hunks.",
  );
}

/** Retained compatibility error: broad merge is unavailable at the native boundary. */
export async function worktreeMerge(_runId: string): Promise<MergeOutcome> {
  throw new Error(
    "Review isolated edits, select hunks, and confirm main application before applying.",
  );
}

export async function worktreeRemove(runId: string): Promise<void> {
  await callOrThrow<void>("worktree_remove", { runId });
}

// ── Validation checks (Phase 5) ───────────────────────────────────────────

export interface CheckResult {
  kind: string;
  stdout: string;
  stderr: string;
  code: number;
}

export async function runCheck(
  kind: string,
  cwd?: string,
  expectedWorkspaceRoot: string | null = cwd ?? null,
): Promise<CheckResult | null> {
  if (!isTauri()) return null;
  const desktop = await bindings();
  if (!desktop) return null;
  if (!expectedWorkspaceRoot) throw new Error("Open a workspace before running checks.");
  const { getTrustConfig } = await import("./trust");
  if (getTrustConfig(expectedWorkspaceRoot).trust !== "trusted") {
    throw new Error("Trust this workspace in Settings → Permissions to run its project checkers.");
  }
  return desktop.invoke<CheckResult>("run_check", { kind, cwd, expectedWorkspaceRoot });
}

export interface TaskRunResult {
  stdout: string;
  stderr: string;
  code: number;
}

export async function runTaskCommand(
  command: string,
  args: string[],
  cwd?: string | null,
): Promise<TaskRunResult | null> {
  return callOrNull<TaskRunResult>("run_task", { command, args, cwd: cwd ?? undefined });
}

export async function fsWatchStart(root: string): Promise<boolean> {
  const b = await bindings();
  if (!b) return false;
  try {
    await b.invoke<void>("fs_watch_start", { root });
    return true;
  } catch {
    return false;
  }
}

export async function fsWatchStop(): Promise<boolean> {
  const b = await bindings();
  if (!b) return false;
  try {
    await b.invoke<void>("fs_watch_stop");
    return true;
  } catch {
    return false;
  }
}

/**
 * Open the native OS folder picker and return the chosen absolute path, or
 * `null` if the user cancelled or the dialog plugin is unavailable (browser
 * preview). Uses the Tauri dialog plugin directly so we don't need a custom
 * Rust command.
 */
export async function pickDirectory(defaultPath?: string | null): Promise<string | null> {
  try {
    const dialog = await import("@tauri-apps/plugin-dialog");
    const selected = await dialog.open({
      directory: true,
      multiple: false,
      title: "Choose your workspace folder",
      ...(defaultPath ? { defaultPath } : {}),
    });
    if (typeof selected === "string") return selected;
    return null;
  } catch {
    return null;
  }
}

/**
 * Open the native OS file picker filtered to llama.cpp `.gguf` weights. Used
 * by Settings → Models to register a locally-downloaded model. Returns the
 * absolute path or `null` if the user cancelled / the dialog plugin is
 * unavailable (browser preview).
 */
export async function pickGgufFile(defaultPath?: string | null): Promise<string | null> {
  try {
    const dialog = await import("@tauri-apps/plugin-dialog");
    const selected = await dialog.open({
      directory: false,
      multiple: false,
      title: "Choose a llama.cpp .gguf model",
      filters: [{ name: "GGUF weights", extensions: ["gguf"] }],
      ...(defaultPath ? { defaultPath } : {}),
    });
    if (typeof selected === "string") return selected;
    return null;
  } catch {
    return null;
  }
}

/**
 * Open the native OS file picker for composer attachments, defaulted to the
 * workspace folder. Returns absolute paths, or `[]` if the user cancelled / the
 * dialog plugin is unavailable (browser preview).
 *
 * Multi-select, because §2.2's composer draws a row of attachment chips and the
 * Gateway's `context_files` is a list. Unfiltered: the agent reads source,
 * config, logs and notes alike, and an extension allowlist here would just be a
 * second, staler copy of what `_safe_file_path` already decides on the server.
 */
export async function pickWorkspaceFiles(defaultPath?: string | null): Promise<string[]> {
  try {
    const dialog = await import("@tauri-apps/plugin-dialog");
    const selected = await dialog.open({
      directory: false,
      multiple: true,
      title: "Attach files to this session",
      ...(defaultPath ? { defaultPath } : {}),
    });
    if (Array.isArray(selected)) return selected;
    return typeof selected === "string" ? [selected] : [];
  } catch {
    return [];
  }
}

/** Push the active workspace root into the Rust supervisor so FS / patch
 *  commands have an authoritative scope to validate against. */
export async function setWorkspaceRoot(root: string | null): Promise<boolean> {
  if (!isTauri()) {
    const workspace = await webFsGet<{ root: string }>("/api/workspace");
    return workspace != null && root === workspace.root;
  }
  const b = await bindings();
  if (!b) return false;
  try {
    await b.invoke<void>("set_workspace_root", { root });
    return true;
  } catch {
    return false;
  }
}

/** Apply a unified diff to a file inside the active workspace. Throws on
 *  rejection (mismatch, outside workspace) so the caller can surface the
 *  error to the user instead of silently swallowing a failed accept. */
export async function applyPatch(
  _workspaceRoot: string,
  _filePath: string,
  _unifiedDiff: string,
): Promise<ApplyPatchResult | null> {
  throw new Error(
    "Review the current proposal and apply its selected hunks from the Review panel.",
  );
}

/** Stage and commit a set of workspace operations atomically in Rust. */
export async function applyTransaction(
  _workspaceRoot: string,
  _ops: TransactionOperation[],
): Promise<ApplyTransactionResult | null> {
  throw new Error(
    "Review the current proposal and apply its selected hunks from the Review panel.",
  );
}

/**
 * Query local provenance by path, optionally narrowed to an inclusive line range.
 *
 * Throws rather than degrading to `[]`: "no Run wrote this line" and "the ledger could not be
 * read" are different facts, and a provenance surface that shows the second as the first is
 * lying about history. The caller decides how to say so (`provenance-lens.ts`).
 */
export async function provenanceQuery(query: ProvenanceQuery): Promise<ProvenanceRecord[]> {
  return callOrThrow<ProvenanceRecord[]>("provenance_query", {
    query: {
      path: query.path,
      ...(query.startLine === undefined ? {} : { start_line: query.startLine }),
      ...(query.endLine === undefined ? {} : { end_line: query.endLine }),
    },
  });
}

/** Ask Desktop_Core to write a local Markdown report under `<workspace>/.zoc/`. */
export async function provenanceExport(args: { path?: string } = {}): Promise<ProvenanceReport> {
  return callOrThrow<ProvenanceReport>("provenance_export", {
    args: args.path === undefined ? {} : { path: args.path },
  });
}

/** Build, but do not apply, the optional commit trailer for one Run. */
export async function provenanceCommitTrailer(runId: string): Promise<{ trailer: string }> {
  return callOrThrow<{ trailer: string }>("provenance_commit_trailer", {
    run_id: runId,
  });
}

/** Read the effective network policy; this is the inspectable claim, not only the user's toggle. */
export async function offlineStatus(): Promise<OfflineStatus> {
  return (
    (await callOrNull<OfflineStatus>("offline_status")) ?? {
      enabled: false,
      enforced_by_env: false,
      allow_list: [],
      blocked_categories: [],
    }
  );
}

/** Change user-controlled offline mode. Environment enforcement may reject or ignore this request. */
export async function offlineSet(enabled: boolean): Promise<OfflineStatus> {
  return callOrThrow<OfflineStatus>("offline_set", { enabled });
}

/** Ask Desktop_Core's central gate whether this exact destination is currently allowed. */
export async function networkCheck(url: string, cloudInference = false): Promise<boolean> {
  const b = await bindings();
  if (!b) return !cloudInference;
  try {
    await b.invoke<void>("network_check", { url, ...(cloudInference ? { cloudInference } : {}) });
    return true;
  } catch {
    return false;
  }
}

export type DesktopUpdateRecovery =
  | { kind: "busy" }
  | { kind: "downloadInterrupted"; version: string }
  | { kind: "reviewRequired"; id: string; version: string }
  | { kind: "restartRequired"; version: string }
  | { kind: "installed"; version: string };

export interface DesktopUpdaterStatus {
  available: boolean;
  reason: string | null;
  recovery: DesktopUpdateRecovery | null;
  qualification?: boolean;
}

/** Inspect release qualification before offering an update check or install. */
export async function updaterStatus(): Promise<DesktopUpdaterStatus> {
  return (
    (await callOrNull<DesktopUpdaterStatus>("updater_status")) ?? {
      available: false,
      reason: "Application updates are unavailable in this environment.",
      recovery: null,
    }
  );
}

/** Check for an update through the Rust-owned, NetGuard-protected updater. */
export async function updaterCheck(): Promise<DesktopUpdate | null> {
  return callOrThrow<DesktopUpdate | null>("updater_check");
}

/** Download and install the pending update through the same Rust boundary. */
export async function updaterInstall(checkId: string): Promise<void> {
  return callOrThrow<void>("updater_install", { checkId });
}

/** Record that the user checked the uncertain outcome in their package manager. */
export async function updaterAcknowledgeRecovery(id: string): Promise<void> {
  return callOrThrow<void>("updater_acknowledge_recovery", { id });
}

export async function desktopConfigGet(): Promise<DesktopConfig> {
  if (!isTauri()) {
    const workspace = await webFsGet<{ root: string }>("/api/workspace");
    return {
      workspace_root: workspace?.root ?? null,
      first_run_done: workspace != null,
      telemetry_opt_in: false,
      legacy_imported: false,
    };
  }
  return (
    (await callOrNull<DesktopConfig>("desktop_config_get")) ?? {
      workspace_root: null,
      first_run_done: false,
      telemetry_opt_in: false,
      legacy_imported: false,
    }
  );
}

export async function desktopConfigSet(config: DesktopConfig): Promise<DesktopConfig> {
  const out = await callOrNull<DesktopConfig>("desktop_config_set", { config });
  return out ?? config;
}

// ── Local-model list, Desktop_Core-owned (R13.6, task 22.1) ────────────────
//
// Two dedicated commands rather than a field on `desktopConfigSet`, because the
// models list and the workspace root are edited from different surfaces at
// different times: a whole-config write from either would carry the other's
// stale copy. Shapes stay `unknown[]` here — `lib/local-models.ts` owns the
// `LocalModel` type and narrows what comes back, so the bridge has no second
// definition to keep in step.

/** The stored list, or `null` outside the desktop shell. */
export async function localModelsGet(): Promise<unknown[] | null> {
  return callOrNull<unknown[]>("local_models_get");
}

/** Replace the stored list, returning what Desktop_Core wrote, or `null` outside the shell. */
export async function localModelsSet(models: readonly unknown[]): Promise<unknown[] | null> {
  return callOrNull<unknown[]>("local_models_set", { models });
}

// ── Settings scopes on disk (ui-rebuild UR4.1, UR4.3, UR4.4) ───────────────
//
// One pair for both scopes: the renderer's operation is the same either way — read
// a whole scope, write a whole scope — and *which store answers* is deliberately
// the Rust side's business. `user` is a field in `desktop.json`; `workspace` is the
// project's own `.zoc/settings.json`, which is what lets the gateway read it.
//
// Shapes stay `Record<string, unknown>` here for the reason the model list stays
// `unknown[]`: `lib/settings.ts` owns `SETTINGS_REGISTRY` and re-validates every
// value against it, so the bridge has no second copy of the schema to keep in step.

/** The stored scope, or `null` outside the desktop shell. */
export async function settingsScopeGet(
  scope: "user" | "workspace",
): Promise<Record<string, unknown> | null> {
  return callOrNull<Record<string, unknown>>("settings_scope_get", { scope });
}

/** Replace a scope, returning what Desktop_Core wrote, or `null` when it could not. */
export async function settingsScopeSet(
  scope: "user" | "workspace",
  values: Record<string, unknown>,
): Promise<Record<string, unknown> | null> {
  return callOrNull<Record<string, unknown>>("settings_scope_set", { scope, values });
}

export async function legacyDetect(): Promise<LegacyDetection> {
  return (
    (await callOrNull<LegacyDetection>("legacy_detect")) ?? {
      present: false,
      path: null,
      session_count: 0,
    }
  );
}

export async function legacyImport(): Promise<LegacyImportResult> {
  return (
    (await callOrNull<LegacyImportResult>("legacy_import")) ?? {
      imported_sessions: 0,
      imported_settings: false,
    }
  );
}

export async function telemetryLog(
  kind: string,
  meta: Record<string, unknown> = {},
): Promise<void> {
  await callOrNull<void>("telemetry_log", { event: { kind, meta } });
}

// ── Anonymous usage telemetry (§11.2) ─────────────────────────────────────
// `telemetry_event` writes to ~/.zoc-studio/telemetry.jsonl, the *only* store
// eligible for batch upload. `telemetry_log` above is the local-only diagnostic
// channel and is never uploaded.

export interface TelemetryStats {
  opted_in: boolean;
  events: number;
  bytes: number;
  path: string;
}

export async function telemetryEvent(
  kind: string,
  meta: Record<string, unknown> = {},
): Promise<void> {
  await callOrNull<void>("telemetry_event", { event: { kind, meta } });
}

export async function telemetryStats(): Promise<TelemetryStats> {
  return (
    (await callOrNull<TelemetryStats>("telemetry_stats")) ?? {
      opted_in: false,
      events: 0,
      bytes: 0,
      path: "",
    }
  );
}

export async function telemetryDrain(limit?: number): Promise<unknown[]> {
  return (await callOrNull<unknown[]>("telemetry_drain", { limit })) ?? [];
}

export async function telemetryClear(): Promise<void> {
  await callOrNull<void>("telemetry_clear");
}

// ── Response feedback (02-main-screens.md §2.6) ────────────────────────────
// Not telemetry, and deliberately not next to it: a rating is something the user
// wrote about their own run, so it is never uploaded and never gated on
// `telemetry_opt_in`. Rust owns the path (`~/.zoc-studio/feedback.jsonl`) and
// serializes the line, which is what makes "nothing leaves this machine" and
// "one record per rating" properties of the command rather than of the caller.

/** Mirrors Rust `workspace::FeedbackEntry`. `sessionId` is absent — nothing produces one. */
export interface FeedbackEntry {
  runId: string;
  /** The run's model, when it recorded one. */
  model?: string | null;
  verdict: "up" | "down";
  reasons: readonly string[];
  note?: string | null;
}

/**
 * Append one rating and return the file it landed in, or `null` if the write was refused.
 *
 * `callOrThrow` rather than `callOrNull`, then caught by the caller: a rating that silently
 * vanished would still show the user "Thanks — saved", which is the one outcome §2.6's
 * confirmation line must not be able to lie about. The message comes back from Rust's own
 * validation, so a refusal says which cap it hit.
 */
export async function agentFeedbackAppend(entry: FeedbackEntry): Promise<string> {
  return callOrThrow<string>("agent_feedback_append", { entry });
}

// ── Read-only LAN session sharing (§10.1) ─────────────────────────────────

/** Mirrors Rust `share::ShareInfo`. */
export interface ShareInfo {
  url: string;
  token: string;
  run_id: string;
  port: number;
  lan_ip: string;
  viewers: number;
}

/**
 * Start (or return) the read-only LAN share. Throws with the Rust error string
 * when the sidecar isn't up yet or the port can't be bound, so the UI can tell
 * the user *why* sharing is unavailable instead of silently doing nothing.
 */
export async function shareSession(runId: string): Promise<ShareInfo> {
  return callOrThrow<ShareInfo>("share_session", { runId });
}

export async function shareSessionStop(): Promise<void> {
  await callOrNull<void>("share_session_stop");
}

export async function shareSessionStatus(): Promise<ShareInfo | null> {
  return callOrNull<ShareInfo | null>("share_session_status");
}

/** Subscribe to live viewer-count changes. Returns an unsubscribe fn. */
export async function onShareViewers(cb: (count: number) => void): Promise<() => void> {
  const b = await bindings();
  if (!b) return () => undefined;
  try {
    return await b.listen<number>("share://viewers", (e) => cb(e.payload));
  } catch {
    return () => undefined;
  }
}

/** Subscribe to fs://changed events. Returns an unsubscribe fn. */
export async function onFsChanged(cb: (paths: FsChangedPayload) => void): Promise<() => void> {
  const b = await bindings();
  if (!b) return () => undefined;
  try {
    return await b.listen<FsChangedPayload>("fs://changed", (e) => cb(e.payload));
  } catch {
    return () => undefined;
  }
}

export async function onAgentStatus(cb: (ev: AgentStatus) => void): Promise<() => void> {
  const b = await bindings();
  if (!b) return () => undefined;
  try {
    return await b.listen<AgentStatus>("agent://status", (e) => cb(e.payload));
  } catch {
    return () => undefined;
  }
}

/**
 * Ask the desktop shell to spawn `llama-server` with the given `.gguf` weights.
 * `nGpuLayers` controls CPU-only (`0`), hybrid (`1..98`), or GPU-first (`99`)
 * placement. Resolves when `/health` returns 200, rejects on validation or
 * startup failure. Any previously-running `llama-server` is killed first.
 *
 * Browser preview (no Tauri runtime) returns a synthetic offline status so
 * the picker can fall back to a "desktop only" message instead of throwing.
 */
export async function llamacppLoad(
  modelId: string,
  path: string,
  nGpuLayers: number,
  nCtx?: number,
  nThreads?: number,
  nBatch?: number,
  flashAttn?: boolean,
  temperature?: number,
  topP?: number,
  topK?: number,
  repeatPenalty?: number,
  maxTokens?: number,
  host?: string,
  port?: number,
  readinessDeadlineSecs?: number,
  /** Comma-separated `--list-devices` names to offload to; absent = every device llama.cpp finds. */
  devices?: string,
  /** Keep the KV cache in VRAM. Absent = llama.cpp's default of `true`; `false` sends `--no-kv-offload`. */
  kvOffload?: boolean,
  /**
   * Keep the Mixture-of-Experts weights of the first N layers in system RAM (`--n-cpu-moe N`).
   * Absent or `0` = every expert on the accelerator, which is llama.cpp's default.
   */
  nCpuMoe?: number,
  /** KV cache element type for both halves. Absent = llama.cpp's `f16`. Allowlisted in Rust. */
  kvCacheType?: string,
  /** Render the chat template with jinja. Absent = `true`, against llama.cpp's own default. */
  jinja?: boolean,
): Promise<LlamaCppStatus> {
  const b = await bindings();
  if (!b) {
    const h = host?.trim() || "127.0.0.1";
    const p = port ?? 8080;
    const base = `http://${h}:${p}`;
    try {
      const res = await fetch(`${base}/health`);
      if (res.ok) {
        return {
          running: true,
          host: h,
          port: p,
          base_url: base,
          loaded_model_id: modelId,
          loaded_model_path: path,
          n_gpu_layers: nGpuLayers,
          n_ctx: nCtx ?? null,
          n_threads: nThreads ?? null,
          n_batch: nBatch ?? null,
          temperature: temperature ?? null,
          top_p: topP ?? null,
          top_k: topK ?? null,
          repeat_penalty: repeatPenalty ?? null,
          max_tokens: maxTokens ?? null,
          flash_attn: flashAttn ?? null,
          last_error: null,
        };
      }
    } catch {
      // fall through to offline status
    }
    return {
      running: false,
      host: h,
      port: p,
      base_url: null,
      loaded_model_id: null,
      loaded_model_path: null,
      n_gpu_layers: null,
      n_ctx: null,
      n_threads: null,
      n_batch: null,
      temperature: null,
      top_p: null,
      top_k: null,
      repeat_penalty: null,
      max_tokens: null,
      flash_attn: null,
      last_error:
        "Tauri runtime unavailable (browser preview). Start llama-server on the configured host/port or use the desktop app.",
    };
  }
  return b.invoke<LlamaCppStatus>("llamacpp_load", {
    modelId,
    path,
    nGpuLayers,
    nCtx,
    nThreads,
    nBatch,
    flashAttn,
    temperature,
    topP,
    topK,
    repeatPenalty,
    maxTokens,
    host,
    port,
    // R3.10 — the per-model Readiness_Deadline override; the Desktop_Shell
    // falls back to DEFAULT_READINESS_DEADLINE when this is undefined (R3.11).
    readinessDeadlineSecs,
    devices,
    kvOffload,
    nCpuMoe,
    kvCacheType,
    jinja,
  });
}

/**
 * What a `.gguf`'s header says about the model — mirrors Rust `gguf::GgufMetadata`.
 *
 * Every field is nullable because a GGUF is only required to carry `general.architecture`; a
 * converter that omitted a count leaves the reading absent rather than having the reader invent one.
 */
export interface GgufMetadata {
  /** `qwen35`, `mellum`, `gemma4` — `general.architecture`. */
  architecture: string | null;
  /** Transformer blocks. The honest denominator for a partial-offload fraction. */
  block_count: number | null;
  /** Experts per MoE layer. `> 1` is what makes a model MoE; a dense model omits it or carries 0. */
  expert_count: number | null;
  /** Experts routed per token — `8` of `64` on Mellum2-12B-A2.5B. */
  expert_used_count: number | null;
}

/**
 * Open or close the webview inspector, returning the state the window was left in.
 *
 * Real in a shipped build, not only under `cargo tauri dev`: `open_devtools` is gated on
 * `debug_assertions` or tauri's `devtools` feature, and the feature is now on. Settings → Developer
 * drew this switch disabled for a release with a tooltip naming a capability that does not exist.
 */
export async function toggleDevtools(open: boolean): Promise<boolean | null> {
  return callOrNull<boolean>("toggle_devtools", { open });
}

/** Is the inspector open? Read on mount so the switch starts in the right position. */
export async function devtoolsOpen(): Promise<boolean | null> {
  return callOrNull<boolean>("devtools_open");
}

/** Is this a Mixture-of-Experts model, and so eligible for `--n-cpu-moe`? Mirrors `GgufMetadata::is_moe`. */
export function isMoeModel(meta: GgufMetadata | null): boolean {
  return meta !== null && meta.expert_count !== null && meta.expert_count > 1;
}

/**
 * Read one model's GGUF header. Local file read, no network.
 *
 * `null` outside the desktop shell. Its own command rather than a field on the fit probe: the answer
 * is a property of the file, asked once per model, not once per layer-count change.
 */
export async function ggufMetadata(path: string): Promise<GgufMetadata | null> {
  return callOrNull<GgufMetadata>("gguf_metadata", { path });
}

/**
 * One accelerator the engine that would load next can offload to.
 *
 * Mirrors `llama_server.rs`'s `EngineDevice`. Distinct from `HardwareProfile`'s GPU fields, which read
 * DRM sysfs: those describe the machine, these describe what *this* llama-server build can reach. A
 * CPU-only build on a two-card machine returns `[]`, which is the answer that says "install a Vulkan
 * or ROCm build" rather than "you have no GPU".
 */
export interface EngineDevice {
  /** The token `--device` takes — `Vulkan0`, `ROCm1`, `CUDA0`. */
  name: string;
  description: string;
  total_mib: number | null;
  free_mib: number | null;
}

/**
 * Ask the resolved engine what it can offload to.
 *
 * Throws rather than returning `null` on failure, and that is deliberate: this shells out to
 * `llama-server --list-devices`, which can fail for reasons a user must read — a selected build whose
 * directory was deleted, a Vulkan loader that is not installed, a driver that hangs the probe. Folding
 * those into "no devices" is the same silence that made a failing load look like a missing feature.
 * Outside the desktop shell there is nothing to ask, so that case is `null`.
 */
export async function llamacppDevices(): Promise<EngineDevice[] | null> {
  const b = await bindings();
  if (!b) return null;
  return b.invoke<EngineDevice[]>("llamacpp_devices");
}

/**
 * Stop every resident `llama-server` and give its RAM and VRAM back.
 *
 * `callOrThrow`, not `callOrNull`, and that difference is a bug fix. `callOrNull` swallows the rejection
 * and answers `null`, which every caller here reads as "not in the desktop shell" and answers by drawing
 * a *stopped* status it invented. So a failed unload reported success while `llama-server` stayed alive
 * holding 10+ GB of VRAM — the user pressed the button, the UI agreed, and nothing was freed. Freeing
 * memory is the one operation whose failure must be impossible to miss, so it rejects and the callers
 * show the reason.
 */
export async function llamacppUnload(): Promise<LlamaCppStatus> {
  return callOrThrow<LlamaCppStatus>("llamacpp_unload");
}

export async function llamacppStatus(): Promise<LlamaCppStatus | null> {
  return callOrNull<LlamaCppStatus>("llamacpp_status");
}

export async function onLlamaCppStatus(cb: (ev: LlamaCppStatus) => void): Promise<() => void> {
  const b = await bindings();
  if (!b) return () => undefined;
  try {
    return await b.listen<LlamaCppStatus>("llamacpp://status", (e) => cb(e.payload));
  } catch {
    return () => undefined;
  }
}

// ── Engine registry (Settings → Runtime §5.9) ─────────────────────────────

/** Mirrors Rust `engine_registry::EngineBackend`. */
export type EngineBackend = "cpu" | "vulkan" | "cuda" | "rocm" | "sycl" | "openvino" | "opencl";

/** Mirrors Rust `engine_registry::EngineBuild` — one downloadable llama.cpp release asset. */
export interface EngineBuild {
  /** `b10566-vulkan-x64`, derived in Rust from the asset name and safe as a directory component. */
  id: string;
  build: string;
  asset: string;
  backend: EngineBackend;
  backend_variant: string | null;
  os: string;
  arch: string;
  size_bytes: number;
  /**
   * GitHub's own SHA-256 for the asset, or `null` for one uploaded before it computed them.
   *
   * `null` is not a warning to click past: `engine_install` refuses the build, because downloading a
   * binary over the network and then not checking it is the one thing this feature must not do.
   */
  sha256: string | null;
  url: string;
  archive: "tar-gz" | "zip";
}

/** Mirrors Rust `engine_registry::EngineCatalog`. */
export interface EngineCatalog {
  build: string;
  recommended: EngineBackend;
  /**
   * Is the recommended backend actually published for this platform? Upstream currently disables the
   * Ubuntu ROCm build, so an AMD Linux machine's answer is `false` and the page says so rather than
   * promoting Vulkan to "recommended".
   */
  recommended_available: boolean;
  os: string;
  arch: string;
  builds: EngineBuild[];
}

/** Mirrors Rust `engine_install::InstalledEngine`. */
export interface InstalledEngine {
  id: string;
  build: string;
  asset: string;
  backend: EngineBackend;
  backend_variant: string | null;
  dir: string;
  server_path: string;
  sha256: string;
  size_bytes: number;
  installed_at: string;
}

export type EngineInstallState =
  | "queued"
  | "downloading"
  | "verifying"
  | "unpacking"
  | "complete"
  | "cancelled"
  | "error";

/** Mirrors Rust `engine_install::InstallProgress`, pushed on `engine://install-progress`. */
export interface EngineInstallProgress {
  id: string;
  build: string;
  asset: string;
  state: EngineInstallState;
  bytes_downloaded: number;
  bytes_total: number;
  bytes_per_sec: number;
  eta_seconds: number | null;
  error: string | null;
  server_path: string | null;
}

/** Mirrors Rust `engine_install::EngineInventory` — the local half, which needs no network. */
export interface EngineInventory {
  root: string;
  installed: InstalledEngine[];
  selected: string | null;
  active: EngineInstallProgress | null;
}

/**
 * The installed engines and the current selection. Local only — no request.
 *
 * `null` outside the desktop shell, which is the honest answer: a browser preview has no engine
 * directory, and an empty inventory would claim it looked and found nothing installed.
 */
export async function engineInventory(): Promise<EngineInventory | null> {
  return callOrNull<EngineInventory>("engine_inventory");
}

/**
 * Ask the llama.cpp releases API what this machine could install. **Makes one outbound request**, so
 * it is called from a button and never on mount — design §11's local-first rule, the same one that
 * keeps the model catalog behind a toggle.
 *
 * Throws rather than returning `null`: a refusal here has a reason the user needs to read (offline
 * mode, a rate limit, no build published for this platform), and swallowing it would draw an empty
 * list as though upstream shipped nothing.
 */
export async function engineRegistryList(): Promise<EngineCatalog> {
  return callOrThrow<EngineCatalog>("engine_registry_list");
}

/**
 * Download, verify and unpack one build. Resolves when the install is complete; progress arrives on
 * {@link onEngineInstallProgress} meanwhile.
 *
 * Only the tag and the asset name cross the boundary. Desktop_Core re-resolves the URL, the size and
 * the digest from the release API, so this call cannot aim the download anywhere.
 */
export async function engineInstall(build: string, asset: string): Promise<InstalledEngine> {
  return callOrThrow<InstalledEngine>("engine_install", { build, asset });
}

/** Stop the running install. `false` when there was nothing to stop. */
export async function engineInstallCancel(): Promise<boolean> {
  return (await callOrNull<boolean>("engine_install_cancel")) ?? false;
}

/** Choose the engine the next model load spawns; `null` returns to the bundled build. */
export async function engineSelect(id: string | null): Promise<string | null> {
  return callOrThrow<string | null>("engine_select", { id });
}

export async function engineUninstall(id: string): Promise<void> {
  await callOrThrow<void>("engine_uninstall", { id });
}

export async function onEngineInstallProgress(
  cb: (ev: EngineInstallProgress) => void,
): Promise<() => void> {
  const b = await bindings();
  if (!b) return () => undefined;
  try {
    return await b.listen<EngineInstallProgress>("engine://install-progress", (e) => cb(e.payload));
  } catch {
    return () => undefined;
  }
}

// Re-export to keep callOrThrow available for callers that want a real
// rejection (e.g. interactive Apply button surfaces) instead of `null`.
export const _tauriInvokeOrThrow = callOrThrow;

/** Test-only reset. */
export function __resetTauriBridge(): void {
  cached = undefined;
}
