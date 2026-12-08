import { beforeEach, describe, expect, it, vi } from "vitest";
const native = vi.hoisted(() => ({
  updaterCheck: vi.fn(), updaterStatus: vi.fn(), updaterInstall: vi.fn(), networkCheck: vi.fn(),
}));
const relaunch = vi.hoisted(() => vi.fn());
vi.mock("../tauri-bridge", () => native);
vi.mock("@tauri-apps/plugin-process", () => ({ relaunch }));
import {
  DISMISS_WINDOW_MS,
  RELEASES_URL,
  checkForUpdate,
  checkForUpdateDetailed,
  dismissUpdate,
  installUpdate,
  isDismissed,
  releaseNotesApiUrl,
} from "../auto-update";

/** In-memory Storage stand-in. */
function memoryStorage() {
  const map = new Map<string, string>();
  return {
    getItem: (k: string) => map.get(k) ?? null,
    setItem: (k: string, v: string) => void map.set(k, v),
    clear: () => map.clear(),
  };
}

const NOW = 1_800_000_000_000;

beforeEach(() => {
  vi.resetAllMocks();
  native.updaterCheck.mockRejectedValue(new Error("Unavailable"));
  native.updaterStatus.mockResolvedValue({ available: false, reason: "Update qualification is pending." });
});

describe("isDismissed / dismissUpdate", () => {
  it("is not dismissed before anything is recorded", () => {
    expect(isDismissed("0.0.3", NOW, memoryStorage())).toBe(false);
  });

  it("suppresses the same version inside the 24h window", () => {
    const storage = memoryStorage();
    dismissUpdate("0.0.3", NOW, storage);
    expect(isDismissed("0.0.3", NOW + 1000, storage)).toBe(true);
    expect(isDismissed("0.0.3", NOW + DISMISS_WINDOW_MS - 1, storage)).toBe(true);
  });

  it("expires exactly at the window boundary", () => {
    const storage = memoryStorage();
    dismissUpdate("0.0.3", NOW, storage);
    expect(isDismissed("0.0.3", NOW + DISMISS_WINDOW_MS, storage)).toBe(false);
  });

  it("does not suppress a different (newer) version", () => {
    const storage = memoryStorage();
    dismissUpdate("0.0.3", NOW, storage);
    expect(isDismissed("0.0.4", NOW + 1000, storage)).toBe(false);
  });

  it("ignores corrupt storage instead of throwing", () => {
    const storage = memoryStorage();
    storage.setItem("zoc:update-dismissed", "not json");
    expect(isDismissed("0.0.3", NOW, storage)).toBe(false);
  });

  it("tolerates a storage that refuses writes", () => {
    const readOnly = {
      setItem: () => {
        throw new Error("quota");
      },
    };
    expect(() => dismissUpdate("0.0.3", NOW, readOnly)).not.toThrow();
  });
});

describe("releaseNotesApiUrl", () => {
  it("prefixes a bare version with v and leaves tags alone", () => {
    expect(releaseNotesApiUrl("0.0.2")).toMatch(/\/tags\/v0\.0\.2$/);
    expect(releaseNotesApiUrl("v0.0.2")).toMatch(/\/tags\/v0\.0\.2$/);
  });

  it("points at the same repo as the releases page", () => {
    const repo = RELEASES_URL.replace("https://github.com/", "").replace("/releases", "");
    expect(releaseNotesApiUrl("1.0.0")).toContain(repo);
  });
});

describe("checkForUpdate", () => {
  it("resolves to null when the updater plugin is unavailable", async () => {
    // No Tauri runtime in vitest, so the dynamic import fails — which must be
    // indistinguishable from "no update available".
    await expect(checkForUpdate()).resolves.toBeNull();
  });
});

describe("installUpdate", () => {
  it("installs the selected check and relaunches after native success", async () => {
    await installUpdate("specific-check");
    expect(native.updaterInstall).toHaveBeenCalledWith("specific-check");
    expect(relaunch).toHaveBeenCalledTimes(1);
  });

  it("waits for manual recovery when the installer outcome is uncertain", async () => {
    native.updaterInstall.mockRejectedValueOnce(new Error("Check the system package manager"));
    await expect(installUpdate("specific-check")).rejects.toThrow("system package manager");
    expect(relaunch).not.toHaveBeenCalled();
  });
});

describe("detailed update results", () => {
  it("reports pending qualification without accessing the feed", async () => {
    await expect(checkForUpdateDetailed()).resolves.toEqual({ kind: "unavailable", reason: "Update qualification is pending." });
    expect(native.updaterCheck).not.toHaveBeenCalled();
    expect(native.networkCheck).not.toHaveBeenCalled();
  });
  it("does not infer current from an unrelated successful website check", async () => {
    native.updaterStatus.mockResolvedValue({ available: true, reason: null });
    native.networkCheck.mockResolvedValue(true);
    await expect(checkForUpdateDetailed()).resolves.toEqual({ kind: "unreachable", reason: "Unavailable" });
    expect(native.networkCheck).not.toHaveBeenCalled();
    expect(native.updaterInstall).not.toHaveBeenCalled();
  });
  it("reports current only after the qualified native feed returns no update", async () => {
    native.updaterStatus.mockResolvedValue({ available: true, reason: null });
    native.updaterCheck.mockResolvedValue(null);
    await expect(checkForUpdateDetailed()).resolves.toEqual({ kind: "current" });
  });
});
