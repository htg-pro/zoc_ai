/**
 * The first-run download, both renderings of the Catalog_Toggle — ui-rebuild UR3.5, UR3.6, UR3.8.
 *
 * Feature: zoc-ui-rebuild, tasks 5.4, 5.5 and 5.6.
 *
 * Two claims, and the second is the one a fast implementation breaks. **On**, the model step downloads
 * in place: it resolves the repo's file listing, starts the download the listing named, reports bytes
 * and an ETA, cancels, resumes, and registers the finished file as an ordinary `LocalModel` under the
 * catalog's name. **Off** — which is the ship default (A7) — there is no download control at all, only
 * the manual picker and one line naming the setting that would add one. A control that renders and then
 * refuses is the defect UR3.8 names, and it is invisible to a test that only ever runs with the catalog
 * on.
 *
 * ## Mocked at the Tauri boundary, not at the client
 *
 * `@tauri-apps/api` is where the fakes go, so the real `lib/model-catalog.ts` runs: `downloadIdFor`'s
 * id format, the error classification, and the event routing are all under test rather than stubbed.
 * A mock of `@/lib/model-catalog` would have let the card watch the wrong download id for ever.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { CatalogFile, DownloadProgress } from "@zoc-studio/shared-types";

const tauri = vi.hoisted(() => ({
  invoke: vi.fn(),
  listen: vi.fn(),
}));

vi.mock("@tauri-apps/api/core", () => ({ invoke: tauri.invoke }));
vi.mock("@tauri-apps/api/event", () => ({ listen: tauri.listen }));

const cfg = vi.hoisted(() => ({
  value: {
    workspace_root: null as string | null,
    first_run_done: false,
    telemetry_opt_in: false,
    legacy_imported: false,
    catalog_enabled: true,
  },
}));

vi.mock("@/lib/tauri-bridge", () => ({
  isTauri: () => false,
  desktopConfigGet: vi.fn(async () => cfg.value),
  desktopConfigSet: vi.fn(async (next: typeof cfg.value) => Object.assign(cfg.value, next)),
  localModelsGet: vi.fn(async () => []),
  localModelsSet: vi.fn(async (models: unknown[]) => models),
  setWorkspaceRoot: vi.fn(async () => true),
  legacyDetect: vi.fn(async () => ({ present: false, path: null, session_count: 0 })),
  legacyImport: vi.fn(async () => ({ imported_sessions: 0, imported_settings: false })),
  pickDirectory: vi.fn(async () => null),
  pickGgufFile: vi.fn(async () => null),
  telemetryLog: vi.fn(async () => undefined),
  telemetryEvent: vi.fn(async () => undefined),
  onFsChanged: vi.fn(async () => () => undefined),
  onAgentStatus: vi.fn(async () => () => undefined),
  agentRestart: vi.fn(async () => undefined),
}));

/** The probe's answer, per test: `CATALOG_REPOS` knows this model, and one test makes sure it does not. */
const probe = vi.hoisted(() => ({
  model: "Qwen2.5-Coder-7B-Instruct",
  quantization: "Q4_K_M",
}));

vi.mock("@/lib/agent-client", () => ({
  getAgentClient: vi.fn(async () => ({
    hardware: vi.fn(async () => ({
      detected: true,
      gpu_memory_gb: 8,
      system_memory_gb: 16,
      recommendation: {
        model: probe.model,
        quantization: probe.quantization,
        approx_size_gb: 4.7,
        gpu_layers: 999,
        reason: "6 GB+ of VRAM fits a 7B coder model fully on the GPU.",
      },
    })),
    discoverModels: vi.fn(async () => [{ id: "gpt-4o-mini" }]),
  })),
}));

import { OnboardingWizard } from "@/features/onboarding/OnboardingWizard";
import { CATALOG_PICKS, CATALOG_REPOS } from "@/features/onboarding/wizard-steps";
import { downloadIdFor, repoFiles, __resetModelCatalog } from "@/lib/model-catalog";
import { loadLocalModels, saveLocalModels } from "@/lib/local-models";

const REPO = CATALOG_REPOS["Qwen2.5-Coder-7B-Instruct"];
const FILENAME = "qwen2.5-coder-7b-instruct-q4_k_m.gguf";
const DOWNLOAD_ID = downloadIdFor(REPO, FILENAME);
const DOWNLOADED_PATH = `/home/dev/.zoc-studio/models/${FILENAME}`;

/** What the Hub lists for the recommended repo: a shard set, the Q4_K_M, and a larger quant. */
const FILES: CatalogFile[] = [
  {
    repo_id: REPO,
    filename: "qwen2.5-coder-7b-instruct-q8_0-00001-of-00003.gguf",
    quant: "Q8_0",
    size_bytes: 8_100_000_000,
    shard_index: 1,
    shard_count: 3,
    fit: "exceeds",
  },
  {
    repo_id: REPO,
    filename: FILENAME,
    quant: "Q4_K_M",
    size_bytes: 4_700_000_000,
    shard_index: null,
    shard_count: null,
    fit: "fits",
  },
];

function progress(over: Partial<DownloadProgress> = {}): DownloadProgress {
  return {
    download_id: DOWNLOAD_ID,
    repo_id: REPO,
    filename: FILENAME,
    state: "downloading",
    bytes_downloaded: 1_175_000_000,
    bytes_total: 4_700_000_000,
    bytes_per_sec: 12_000_000,
    eta_seconds: 293,
    error: null,
    path: DOWNLOADED_PATH,
    ...over,
  };
}

/**
 * Emits a progress event the way the Rust side does — to **every** open listener.
 *
 * The model step mounts one card per pick and each opens its own subscription, so a harness that kept
 * only the latest callback would deliver to the last card, whose `watching` id is null. Nothing would
 * render and the reason would look like a broken component.
 */
const listeners: ((event: DownloadProgress) => void)[] = [];

function emit(event: DownloadProgress): void {
  act(() => {
    for (const listener of listeners) listener(event);
  });
}

const el = (selector: string) => document.querySelector<HTMLElement>(selector);

/**
 * The step's primary action, by its hook rather than by its words.
 *
 * UR6.8 (task 8.5) makes the label a function of the step's state — "Continue", then "Open proj",
 * then "Load Qwen2.5-Coder-7B-Instruct (Q4_K_M)" — so a name query here asserts copy this suite is
 * not about, and broke on all four call sites when the consequences landed. `onboarding.test.tsx`
 * owns the label assertions.
 */
const nextButton = (): HTMLButtonElement => {
  const control = el("[data-zoc-first-run-next]");
  if (!(control instanceof HTMLButtonElement)) throw new Error("no primary action on this step");
  return control;
};

beforeEach(async () => {
  cfg.value.catalog_enabled = true;
  probe.model = "Qwen2.5-Coder-7B-Instruct";
  probe.quantization = "Q4_K_M";
  listeners.length = 0;
  saveLocalModels([]);
  __resetModelCatalog();
  tauri.listen.mockImplementation(
    async (_event: string, cb: (e: { payload: DownloadProgress }) => void) => {
      const listener = (event: DownloadProgress) => {
        cb({ payload: event });
      };
      listeners.push(listener);
      return () => {
        listeners.splice(listeners.indexOf(listener), 1);
      };
    },
  );
  tauri.invoke.mockImplementation(async (cmd: string, args: Record<string, unknown>) => {
    switch (cmd) {
      case "model_catalog_repo_files":
        return FILES;
      case "model_catalog_download_start":
      case "model_catalog_download_resume":
        return downloadIdFor(String(args.repoId), String(args.filename));
      case "model_catalog_context_length":
        return 32_768;
      default:
        return undefined;
    }
  });
  /*
   * Prime `model-catalog.ts`'s binding cache from *this* module's graph, and it is not optional.
   *
   * `bindings()` caches the first resolution of `import("@tauri-apps/api/core")`, and which module that
   * import resolves to depends on who triggered it: from a test-file call it is the `vi.mock` above,
   * but from inside a React effect it resolved the **real** package — whose `invoke` reads
   * `window.__TAURI_INTERNALS__` and throws. The first caller wins the cache for the whole file, so
   * without this line the card's own mount effect poisons it and every later call in the file talks to
   * a Tauri that is not there: `invoke` is never reached, and the card renders "something unexpected"
   * while the assertions read zero calls.
   */
  await repoFiles("prime/prime").catch(() => undefined);
  tauri.invoke.mockClear();
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

/** Welcome → workspace → the model step, with the local branch open. */
async function toModelStep(): Promise<void> {
  render(<OnboardingWizard />);
  fireEvent.click(await screen.findByRole("button", { name: /get started/i }));
  fireEvent.change(await screen.findByLabelText(/workspace path/i), {
    target: { value: "/tmp/proj" },
  });
  fireEvent.click(nextButton());
  await screen.findByRole("heading", { name: /choose a model/i });
  fireEvent.click(screen.getByRole("button", { name: /local model/i }));
  // The catalog branch renders only once the config read has resolved.
  await waitFor(() => {
    expect(
      el("[data-zoc-first-run-catalog]") ?? el("[data-zoc-first-run-catalog-off]"),
    ).not.toBeNull();
  });
}

/** The model step, then the cloud choice, then the hardware step — where the recommendation is. */
async function toHardwareStep(): Promise<void> {
  await toModelStep();
  fireEvent.click(screen.getByRole("button", { name: /cloud model/i }));
  fireEvent.change(screen.getByLabelText(/api key/i), { target: { value: "sk-test" } });
  fireEvent.click(nextButton());
  await screen.findByRole("heading", { name: /hardware check/i });
}

const downloadControl = (): HTMLButtonElement => {
  const card = el(`[data-zoc-first-run-download="${REPO}"]`);
  const control = card?.querySelector<HTMLButtonElement>("button");
  if (!control) throw new Error("no download control on the recommended pick");
  return control;
};

describe("Feature: zoc-ui-rebuild, task 5.6: the Catalog_Toggle decides the rendering", () => {
  it("offers no download control when the catalog is off, and names the setting instead", async () => {
    cfg.value.catalog_enabled = false;
    await toModelStep();

    // UR3.8: not a disabled button, not a button that fails on press — nothing.
    expect(el("[data-zoc-first-run-catalog]")).toBeNull();
    expect(document.querySelectorAll("[data-zoc-first-run-download]")).toHaveLength(0);
    const line = el("[data-zoc-first-run-catalog-off]");
    expect(line?.textContent).toContain("Enable model catalog");
    expect(line?.textContent).toContain("Settings");
    // The manual path is the whole of what is left, so it has to still be there.
    expect(screen.getByLabelText(/path to a .gguf model/i)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /browse for .gguf/i })).toBeInTheDocument();
    // Nothing was asked of the Hub, which is what "off" has to mean at the boundary too.
    expect(tauri.invoke).not.toHaveBeenCalledWith("model_catalog_repo_files", expect.anything());
  });

  it("offers one download per curated pick when the catalog is on", async () => {
    await toModelStep();
    expect(document.querySelectorAll("[data-zoc-first-run-download]")).toHaveLength(
      CATALOG_PICKS.length,
    );
    expect(el("[data-zoc-first-run-catalog-off]")).toBeNull();
    // Lazily: three cards must not spend three Hub round trips to render.
    expect(tauri.invoke).not.toHaveBeenCalledWith("model_catalog_repo_files", expect.anything());
  });
});

describe("Feature: zoc-ui-rebuild, task 5.4: the download runs in the app", () => {
  it("starts the file the listing named, not a filename it built", async () => {
    await toModelStep();
    fireEvent.click(downloadControl());

    await waitFor(() =>
      expect(tauri.invoke).toHaveBeenCalledWith("model_catalog_download_start", {
        repoId: REPO,
        // The single-file Q4_K_M, not the sharded Q8_0 that is first in the listing.
        filename: FILENAME,
        sizeBytes: 4_700_000_000,
      }),
    );
  });

  it("reports bytes and an ETA while it runs, and cancels beside the bar", async () => {
    await toModelStep();
    fireEvent.click(downloadControl());
    /*
     * Wait for the start to land before emitting.
     *
     * `begin()` resolves the file listing first, so the card learns which `download_id` to watch one
     * microtask chain after the click. An event emitted before then is filtered out by id and the card
     * renders nothing — which would look exactly like a broken component.
     */
    await waitFor(() =>
      expect(tauri.invoke).toHaveBeenCalledWith(
        "model_catalog_download_start",
        expect.objectContaining({ filename: FILENAME }),
      ),
    );
    emit(progress());

    const figures = el("[data-zoc-download-figures]");
    expect(figures?.textContent).toContain("1.2 GB");
    expect(figures?.textContent).toContain("4.7 GB");
    expect(figures?.textContent).toContain("12.0 MB/s");
    // 293s through `formatEta`, which is the shared formatter rather than a second one here.
    expect(figures?.textContent).toContain("4m 53s left");
    expect(el("[role=progressbar]")?.getAttribute("aria-valuenow")).toBe("25");

    fireEvent.click(screen.getByRole("button", { name: /cancel/i }));
    await waitFor(() =>
      expect(tauri.invoke).toHaveBeenCalledWith("model_catalog_download_cancel", {
        downloadId: DOWNLOAD_ID,
      }),
    );
  });

  it("offers Resume after an interruption", async () => {
    await toModelStep();
    fireEvent.click(downloadControl());
    await waitFor(() =>
      expect(tauri.invoke).toHaveBeenCalledWith(
        "model_catalog_download_start",
        expect.objectContaining({ filename: FILENAME }),
      ),
    );
    emit(progress({ state: "paused", bytes_per_sec: 0, eta_seconds: null }));

    fireEvent.click(screen.getByRole("button", { name: /resume/i }));
    await waitFor(() =>
      expect(tauri.invoke).toHaveBeenCalledWith("model_catalog_download_resume", {
        repoId: REPO,
        filename: FILENAME,
      }),
    );
  });

  it("registers the finished file under the catalog's name and adopts it as the choice", async () => {
    await toModelStep();
    expect(nextButton()).toBeDisabled();
    fireEvent.click(downloadControl());
    await waitFor(() =>
      expect(tauri.invoke).toHaveBeenCalledWith(
        "model_catalog_download_start",
        expect.objectContaining({ filename: FILENAME }),
      ),
    );

    emit(progress({ state: "complete", bytes_downloaded: 4_700_000_000, eta_seconds: 0 }));

    await waitFor(() => {
      const registered = loadLocalModels().find((model) => model.path === DOWNLOADED_PATH);
      expect(registered).toBeDefined();
      // `catalogModelName`, not `deriveNameFromPath`: the filename would have read
      // "qwen2.5-coder-7b-instruct-q4_k_m" in the picker.
      expect(registered?.name).toBe("Qwen2.5-Coder-7B-Instruct (Q4_K_M)");
    });
    // Registered once, and the record is the one the step will commit.
    expect(loadLocalModels().filter((m) => m.path === DOWNLOADED_PATH)).toHaveLength(1);
    expect(el("[data-zoc-download-added]")).not.toBeNull();
    // The path reached the wizard's own state, which is what `canAdvance` reads.
    expect((screen.getByLabelText(/path to a .gguf model/i) as HTMLInputElement).value).toBe(
      DOWNLOADED_PATH,
    );
    expect(nextButton()).not.toBeDisabled();
  });

  it("says why a refused search failed, and offers a retry only when one could work", async () => {
    tauri.invoke.mockImplementation(async (cmd: string) => {
      if (cmd === "model_catalog_repo_files") throw { kind: "gated", repo_id: REPO };
      return undefined;
    });
    await toModelStep();
    fireEvent.click(downloadControl());

    await waitFor(() =>
      expect(el("[data-zoc-download-error]")?.textContent).toContain("requires signing in"),
    );
    // `gated` is a state of the world: a Try again beside it is a button that cannot work (R1.4).
    expect(screen.queryByRole("button", { name: /try again/i })).toBeNull();
  });
});

describe("Feature: zoc-ui-rebuild, task 5.5: the recommendation is one click", () => {
  it("states the fit in the card and downloads the recommended file", async () => {
    await toHardwareStep();

    // The step's own "Recommended: …" line, which the walkthrough asserts, is now *also* the card's
    // label — so both are scoped rather than matched by text across the whole step.
    await waitFor(() => expect(el("[data-zoc-download-fit]")).not.toBeNull());
    expect(el("[data-zoc-download-label]")?.textContent).toBe("Qwen2.5-Coder-7B-Instruct (Q4_K_M)");
    expect(screen.getByText(/^Recommended:/).textContent).toContain(
      "Qwen2.5-Coder-7B-Instruct (Q4_K_M)",
    );
    // `describeFit("fits")`, and the measured size beside it — not the probe's approximation.
    expect(el("[data-zoc-download-fit]")?.textContent).toContain("Fits comfortably");
    expect(el("[data-zoc-download-fit]")?.textContent).toContain("4.7 GB");
    // UR6.8: the magnitude is in the label of the action that has one.
    expect(downloadControl().textContent).toContain("4.7 GB");

    fireEvent.click(downloadControl());
    await waitFor(() =>
      expect(tauri.invoke).toHaveBeenCalledWith(
        "model_catalog_download_start",
        expect.objectContaining({ filename: FILENAME }),
      ),
    );
  });

  it("points at Settings for a recommendation the app holds no repo for", async () => {
    // A newer tier in `hardware_probe.py` than `CATALOG_REPOS` knows about. The card must not guess a
    // repo id from the model name, and must not fall back to the old fabricated filename either.
    probe.model = "Qwen4-Coder-70B-Instruct";
    await toHardwareStep();

    await screen.findByText(/Qwen4-Coder-70B-Instruct/);
    expect(document.querySelectorAll("[data-zoc-first-run-download]")).toHaveLength(0);
    expect(el("[data-zoc-first-run-recommendation-manual]")?.textContent).toContain("Settings");
    expect(document.body.textContent).not.toContain(".gguf");
    expect(loadLocalModels()).toHaveLength(0);
  });

  it("never fabricates a path: with the catalog off it points at Settings and chooses nothing", async () => {
    cfg.value.catalog_enabled = false;
    await toHardwareStep();

    expect(document.querySelectorAll("[data-zoc-first-run-download]")).toHaveLength(0);
    expect(el("[data-zoc-first-run-recommendation-manual]")?.textContent).toContain("Settings");
    // The old control patched `modelPath` with `${model}.${quant}.gguf` — a file no disk holds — which
    // satisfied `canAdvance` and registered a `LocalModel` pointing at nothing.
    expect(loadLocalModels()).toHaveLength(0);
    expect(document.body.textContent).not.toContain(".gguf");
  });
});
