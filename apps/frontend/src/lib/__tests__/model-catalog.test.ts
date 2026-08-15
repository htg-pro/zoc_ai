/**
 * Model_Catalog client — task 8.2 (doc/requirements.md R4, design §10).
 *
 * What these pin is the **registration round trip**: a completed download has to
 * become a `LocalModel` that `isLocalModel` accepts and that lands in the
 * existing store exactly once. R4.1's whole point is that Model_Catalog
 * introduces no second store, and the way that claim breaks in practice is a
 * model that persists twice (a duplicate row in the picker) or persists as a
 * shape the narrowing rejects (a model that vanishes on next boot).
 *
 * The error-classification tests alongside them cover R1.4: the renderer decides
 * whether to draw a retry button from `kind` alone, so a `gated` repo offering a
 * retry is a real bug that no type checks.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const tauri = vi.hoisted(() => ({
  invoke: vi.fn(),
  listen: vi.fn(),
}));

vi.mock("@tauri-apps/api/core", () => ({ invoke: tauri.invoke }));
vi.mock("@tauri-apps/api/event", () => ({ listen: tauri.listen }));

const bridge = vi.hoisted(() => ({
  isTauri: vi.fn(() => true),
  localModelsGet: vi.fn(async () => [] as unknown[]),
  localModelsSet: vi.fn(async (models: readonly unknown[]) => models as unknown[]),
  localModelHardwareFit: vi.fn(async () => null),
}));

vi.mock("@/lib/tauri-bridge", () => bridge);

type Catalog = typeof import("@/lib/model-catalog");
type Register = typeof import("@/lib/model-catalog-register");
type LocalModels = typeof import("@/lib/local-models");

async function load(): Promise<{ catalog: Catalog; register: Register; models: LocalModels }> {
  vi.resetModules();
  return {
    catalog: await import("@/lib/model-catalog"),
    register: await import("@/lib/model-catalog-register"),
    models: await import("@/lib/local-models"),
  };
}

function fakeStorage(): Storage {
  const map = new Map<string, string>();
  return {
    getItem: (k: string) => map.get(k) ?? null,
    setItem: (k: string, v: string) => void map.set(k, String(v)),
    removeItem: (k: string) => void map.delete(k),
    clear: () => map.clear(),
    key: (i: number) => Array.from(map.keys())[i] ?? null,
    get length() {
      return map.size;
    },
  } as Storage;
}

/** A terminal `complete` event, as the Rust side emits it. */
function completed(overrides: Partial<import("@zoc-studio/shared-types").DownloadProgress> = {}) {
  return {
    download_id: "bartowski__Meta-Llama-3.1-8B-Instruct-GGUF/model-Q4_K_M.gguf",
    repo_id: "bartowski/Meta-Llama-3.1-8B-Instruct-GGUF",
    filename: "model-Q4_K_M.gguf",
    state: "complete",
    bytes_downloaded: 4_920_000_000,
    bytes_total: 4_920_000_000,
    bytes_per_sec: 0,
    eta_seconds: null,
    error: null,
    path: "/home/u/.zoc-studio/models/bartowski__Meta-Llama-3.1-8B-Instruct-GGUF/model-Q4_K_M.gguf",
    ...overrides,
  };
}

beforeEach(() => {
  vi.stubGlobal("localStorage", fakeStorage());
  tauri.invoke.mockReset();
  tauri.listen.mockReset();
  bridge.localModelsSet.mockClear();
  bridge.localModelsSet.mockImplementation(
    async (models: readonly unknown[]) => models as unknown[],
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
});

// ── Registration round trip (task 8.2, R4.1) ──────────────────────────────

describe("a completed download becomes a LocalModel", () => {
  it("round-trips through isLocalModel and persists exactly once", async () => {
    const { register, models } = await load();
    const event = completed();

    const model = {
      id: models.makeModelId(event.path),
      name: register.catalogModelName(event.repo_id, "Q4_K_M"),
      path: event.path,
      n_gpu_layers: models.DEFAULT_N_GPU_LAYERS,
      n_ctx: models.DEFAULT_CONTEXT_WINDOW,
    };

    // The narrowing `hydrateLocalModels` applies on every boot. A model that
    // fails it is one that disappears the next time the app starts.
    expect(models.isLocalModel(model)).toBe(true);

    await models.persistLocalModels([model]);

    // design §10 — *exactly* once. Two writes would mean a second registration
    // path had crept in beside the existing one, which is what R4.1 forbids.
    expect(bridge.localModelsSet).toHaveBeenCalledTimes(1);
    expect(bridge.localModelsSet).toHaveBeenCalledWith([model]);

    // And it comes back out as the same model, not a stripped copy.
    const stored = (await bridge.localModelsSet.mock.results[0]?.value) as unknown[];
    expect(stored.filter(models.isLocalModel)).toEqual([model]);
  });

  it("gives two quantizations of one repo distinct ids and names", async () => {
    // The picker keys on `id` and shows `name`. If either collided, downloading
    // Q5 after Q4 would silently replace it in the list.
    const { register, models } = await load();
    const q4 = completed();
    const q5 = completed({
      filename: "model-Q5_K_M.gguf",
      path: q4.path.replace("Q4_K_M", "Q5_K_M"),
    });

    expect(models.makeModelId(q4.path)).not.toEqual(models.makeModelId(q5.path));
    expect(register.catalogModelName(q4.repo_id, "Q4_K_M")).not.toEqual(
      register.catalogModelName(q5.repo_id, "Q5_K_M"),
    );
  });

  it("names a model from its repo and quant, not its filename", async () => {
    const { register } = await load();

    // The `-GGUF` suffix describes the format, and every model here is one.
    expect(register.catalogModelName("bartowski/Meta-Llama-3.1-8B-Instruct-GGUF", "Q4_K_M")).toBe(
      "Meta-Llama-3.1-8B-Instruct (Q4_K_M)",
    );
    expect(register.catalogModelName("Qwen/Qwen2.5-Coder-7B-Instruct-gguf", "Q8_0")).toBe(
      "Qwen2.5-Coder-7B-Instruct (Q8_0)",
    );
    // An unparsed quant drops the parenthetical rather than printing "(null)".
    expect(register.catalogModelName("acme/Model-GGUF", null)).toBe("Model");
  });

  it("falls back to the default context window when the repo advertises none", async () => {
    // The *expected* path for a GGUF-only repo, not the error path (R4.3).
    const { register, models } = await load();
    tauri.invoke.mockResolvedValueOnce(null);
    expect(await register.contextWindowFor("acme/Model-GGUF")).toBe(models.DEFAULT_CONTEXT_WINDOW);

    tauri.invoke.mockResolvedValueOnce(32_768);
    expect(await register.contextWindowFor("Qwen/Qwen2.5-Coder-7B")).toBe(32_768);
  });

  it("still registers when the context lookup fails", async () => {
    // A model already on disk must not be stranded because an optional metadata
    // request 429'd.
    const { register, models } = await load();
    tauri.invoke.mockRejectedValueOnce({ kind: "rate-limited", retry_after_secs: 30 });
    expect(await register.contextWindowFor("acme/Model-GGUF")).toBe(models.DEFAULT_CONTEXT_WINDOW);
  });
});

// ── Error classification (R1.4, design §9) ────────────────────────────────

describe("catalog errors drive the retry affordance", () => {
  it("offers no retry for gated or disabled", async () => {
    const { catalog } = await load();
    // Neither is a transient fault: v1 has no auth token, and retrying a
    // setting does not change it. A retry button on either cannot work.
    expect(catalog.isRetryable({ kind: "gated", repo_id: "a/b" })).toBe(false);
    expect(catalog.isRetryable({ kind: "disabled" })).toBe(false);
  });

  it("offers a retry for every transient failure", async () => {
    const { catalog } = await load();
    for (const error of [
      { kind: "network", detail: "reset" },
      { kind: "rate-limited", retry_after_secs: 30 },
      { kind: "not-found", repo_id: "a/b" },
      { kind: "unexpected", detail: "502" },
    ] as const) {
      expect(catalog.isRetryable(error), error.kind).toBe(true);
    }
  });

  it("describes every kind without leaking a path or an identifier", async () => {
    const { catalog } = await load();
    for (const error of [
      { kind: "network", detail: "/home/u/.zoc-studio/secret" },
      { kind: "rate-limited", retry_after_secs: null },
      { kind: "rate-limited", retry_after_secs: 30 },
      { kind: "not-found", repo_id: "a/b" },
      { kind: "gated", repo_id: "a/b" },
      { kind: "disabled" },
      { kind: "unexpected", detail: "/home/u/.zoc-studio/secret" },
    ] as const) {
      const text = catalog.describeCatalogError(error);
      expect(text.length).toBeGreaterThan(0);
      // Rendered verbatim in the panel, so a raw detail string must not reach
      // it — `secrets.rs` applies the same rule to its own error copy.
      expect(text).not.toContain(".zoc-studio");
    }
    expect(catalog.describeCatalogError({ kind: "rate-limited", retry_after_secs: 30 })).toContain(
      "30s",
    );
  });

  it("recognises a Rust error payload but not an arbitrary throw", async () => {
    const { catalog } = await load();
    expect(catalog.isCatalogError({ kind: "gated", repo_id: "a/b" })).toBe(true);
    expect(catalog.isCatalogError(new Error("boom"))).toBe(false);
    expect(catalog.isCatalogError(null)).toBe(false);
    expect(catalog.isCatalogError("gated")).toBe(false);
  });
});

// ── Fit badge (R2.4, R2.5) ────────────────────────────────────────────────

describe("fit badges", () => {
  it("renders nothing when the machine could not be measured", async () => {
    // R2.5 — omitting the badge is honest; a default verdict would be a claim
    // about hardware we never saw.
    const { catalog } = await load();
    expect(catalog.describeFit(null)).toBeNull();
    // An unrecognised verdict from a newer Rust build is also no badge, rather
    // than a wrong one.
    expect(catalog.describeFit("something-new")).toBeNull();
  });

  it("maps each verdict to the label R2.4 names", async () => {
    const { catalog } = await load();
    expect(catalog.describeFit("fits")?.label).toBe("Fits comfortably");
    expect(catalog.describeFit("tight")?.label).toBe("Will run, mostly CPU");
    expect(catalog.describeFit("exceeds")?.label).toBe("Likely too large");
  });
});

// ── Formatting ────────────────────────────────────────────────────────────

describe("formatting", () => {
  it("uses decimal units, matching what the Hub itself displays", async () => {
    // A 4.92 GB file shown as "4.58 GiB" beside Hugging Face's own "4.92 GB"
    // reads as a different file.
    const { catalog } = await load();
    expect(catalog.formatBytes(4_920_000_000)).toBe("4.9 GB");
    expect(catalog.formatBytes(512_000_000)).toBe("512 MB");
    expect(catalog.formatBytes(0)).toBe("0 B");
    expect(catalog.formatBytes(-1)).toBe("0 B");
    expect(catalog.formatBytes(Number.NaN)).toBe("0 B");
  });

  it("renders an unknown ETA as a dash rather than zero seconds", async () => {
    // "0 seconds remaining" forever is worse than showing nothing.
    const { catalog } = await load();
    expect(catalog.formatEta(null)).toBe("—");
    expect(catalog.formatEta(Number.POSITIVE_INFINITY)).toBe("—");
    expect(catalog.formatEta(45)).toBe("45s");
    expect(catalog.formatEta(260)).toBe("4m 20s");
    expect(catalog.formatEta(7_500)).toBe("2h 5m");
  });

  it("puts the size in the download action's own label (ui-rebuild UR6.8, task 8.5)", async () => {
    // The magnitude belongs in the label, not only in the row beside it: "Download" is a bare verb
    // for an action that is about to spend 4.9 GB of someone's disk and bandwidth.
    const { catalog } = await load();
    expect(catalog.downloadActionLabel(4_920_000_000)).toBe("Download · 4.9 GB");
    expect(catalog.downloadActionLabel(512_000_000)).toBe("Download · 512 MB");
  });

  it("falls back to the bare verb when the size is not known yet (UR6.8)", async () => {
    // First run resolves the Hub listing on the first press, so the button exists before a size
    // does. A fabricated "0 B" would be a worse label than no magnitude at all.
    const { catalog } = await load();
    expect(catalog.downloadActionLabel(null)).toBe("Download");
    expect(catalog.downloadActionLabel(0)).toBe("Download");
    expect(catalog.downloadActionLabel(Number.NaN)).toBe("Download");
  });
});

// ── Transport (R8.2, design §8) ───────────────────────────────────────────

describe("the client surface", () => {
  it("passes an empty query through so the Hub returns the trending list", async () => {
    // R1.1 — Rust omits `search=` entirely for an empty query, which is what
    // makes the Hub sort by downloads instead of matching the empty string.
    const { catalog } = await load();
    tauri.invoke.mockResolvedValueOnce([]);
    await catalog.searchCatalog("");
    expect(tauri.invoke).toHaveBeenCalledWith("model_catalog_search", { query: "", limit: 25 });
  });

  it("rethrows the Rust error payload rather than swallowing it", async () => {
    // The browse half must not degrade to an empty list: R1.4's retry
    // affordance needs to know *why* the call failed.
    const { catalog } = await load();
    tauri.invoke.mockRejectedValueOnce({ kind: "gated", repo_id: "a/b" });
    await expect(catalog.searchCatalog("llama")).rejects.toMatchObject({ kind: "gated" });
  });

  it("degrades the local-only reads to an empty answer", async () => {
    // A failed disk scan and an empty disk render identically, so there is
    // nothing for a caller to do with the difference.
    const { catalog } = await load();
    tauri.invoke.mockRejectedValueOnce(new Error("no such directory"));
    await expect(catalog.listPaused()).resolves.toEqual([]);
    tauri.invoke.mockRejectedValueOnce(new Error("no such directory"));
    await expect(catalog.diskUsage()).resolves.toBe(0);
  });

  it("resumes by repo and filename, never by the download id", async () => {
    // The id is `<owner>__<repo>/<filename>` and that mapping is not reversible
    // when an owner's own name contains `__`.
    const { catalog } = await load();
    tauri.invoke.mockResolvedValueOnce("id");
    await catalog.resumeDownload("we__ird/model", "m.gguf");
    expect(tauri.invoke).toHaveBeenCalledWith("model_catalog_download_resume", {
      repoId: "we__ird/model",
      filename: "m.gguf",
    });
  });

  it("mints the same download id Rust does", async () => {
    // The renderer looks a row up by this id before its first event arrives, so
    // a mismatch means the Download button never shows progress.
    const { catalog } = await load();
    expect(catalog.downloadIdFor("bartowski/Model-GGUF", "m-Q4_K_M.gguf")).toBe(
      "bartowski__Model-GGUF/m-Q4_K_M.gguf",
    );
    // A nested weight keeps its subdirectory — the tree listing is recursive,
    // so `shards/…` is a filename downloads really use.
    expect(catalog.downloadIdFor("o/r", "shards/m.gguf")).toBe("o__r/shards/m.gguf");
    // Every slash in the repo id is replaced, matching Rust's `replace('/', "__")`.
    // A single-replacement version would drift on any future multi-slash id.
    expect(catalog.downloadIdFor("a/b/c", "m.gguf")).toBe("a__b__c/m.gguf");
  });

  it("returns a no-op unsubscribe outside the desktop shell", async () => {
    const { catalog } = await load();
    tauri.listen.mockRejectedValueOnce(new Error("no tauri"));
    const dispose = await catalog.subscribeDownloadProgress(() => undefined);
    expect(() => dispose()).not.toThrow();
  });

  it("routes every progress event through one subscription", async () => {
    // design §8 — the payload carries its own `download_id`, so a caller routes
    // by that rather than opening a listener per row.
    const { catalog } = await load();
    const seen: string[] = [];
    tauri.listen.mockImplementation(
      async (_event: string, cb: (e: { payload: unknown }) => void) => {
        cb({ payload: completed({ download_id: "a" }) });
        cb({ payload: completed({ download_id: "b" }) });
        return () => undefined;
      },
    );
    await catalog.subscribeDownloadProgress((p) => seen.push(p.download_id));
    expect(seen).toEqual(["a", "b"]);
    expect(tauri.listen).toHaveBeenCalledTimes(1);
    expect(tauri.listen).toHaveBeenCalledWith(catalog.PROGRESS_EVENT, expect.any(Function));
  });
});
