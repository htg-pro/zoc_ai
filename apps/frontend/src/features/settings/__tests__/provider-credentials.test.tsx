import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { endpointProviderKeyName } from "@zoc-studio/shared-types/provider-endpoints";

import { memoryStorage } from "@/__tests__/memory-storage";
import {
  loadProviders,
  providerKeyName,
  saveProviders,
  type ProviderConfig,
} from "@/lib/providers";
import { ModelDefaultsPage } from "../pages/ModelDefaultsPage";

const { clear, has, save, reachability } = vi.hoisted(() => ({
  clear: vi.fn(),
  has: vi.fn(),
  save: vi.fn(),
  reachability: vi.fn(),
}));

const DRAFT_KEY = "zoc-studio.pending-provider.v1";
const CATALOGUE_KEY = "zoc-studio.providers.v1";

vi.mock("@tauri-apps/api/core", () => ({
  invoke: (command: string, args: { key: string; value?: string }) => {
    switch (command) {
      case "secret_clear":
        return clear(args.key);
      case "secret_set":
        return save(args.key, args.value);
      case "secret_has":
        return has(args.key);
      case "secret_backend_status":
        return Promise.resolve({ backend: "keychain", degraded: false, reason: null });
      default:
        throw new Error(`Unexpected command: ${command}`);
    }
  },
}));

vi.mock("@/lib/tauri-bridge", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/tauri-bridge")>()),
  isTauri: () => true,
  llamacppStatus: async () => null,
  offlineStatus: async () => ({ enabled: false }),
  networkCheck: reachability,
}));
vi.mock("../LocalModels", () => ({ LocalModels: () => null }));
vi.mock("../local-model-edit", () => ({
  useResidentModel: () => null,
  patchResidentModel: vi.fn(),
}));

const provider: ProviderConfig = {
  id: "fixture-provider",
  name: "Fixture Provider",
  baseUrl: "https://fixture.invalid/v1",
  requiresKey: true,
  builtin: false,
  models: [],
};

beforeEach(() => {
  vi.stubGlobal("localStorage", memoryStorage());
  clear.mockReset().mockResolvedValue(undefined);
  has.mockReset().mockResolvedValue(true);
  save.mockReset().mockResolvedValue({ backend: "vault", durable: true });
  reachability.mockReset().mockResolvedValue(true);
  localStorage.removeItem(DRAFT_KEY);
  saveProviders([provider]);
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  saveProviders([]);
  vi.unstubAllGlobals();
});

async function renderSettings() {
  await act(async () => {
    render(<ModelDefaultsPage />);
  });
}

async function click(element: HTMLElement) {
  await act(async () => {
    fireEvent.click(element);
  });
}

async function fillNewProvider() {
  await renderSettings();
  await click(screen.getByRole("button", { name: "Add provider" }));
  fireEvent.change(screen.getByLabelText("Name"), { target: { value: "Retry Provider" } });
  fireEvent.change(screen.getByLabelText("Base URL"), {
    target: { value: "https://retry.invalid/v1" },
  });
  fireEvent.change(screen.getByLabelText("API key"), { target: { value: "fixture-key" } });
}

function submitProvider() {
  const form = screen.getByLabelText("API key").closest("form")!;
  return click(within(form).getByRole("button", { name: "Add provider" }));
}

function rejectNextWrite(storageKey: string) {
  const original = localStorage.setItem.bind(localStorage);
  let rejected = false;
  vi.spyOn(localStorage, "setItem").mockImplementation((key, value) => {
    if (key === storageKey && !rejected) {
      rejected = true;
      throw new DOMException("Storage full", "QuotaExceededError");
    }
    original(key, value);
  });
}

it("keeps the provider and its removal control visible until native deletion succeeds", async () => {
  clear.mockRejectedValueOnce(new Error("vault unavailable"));
  await renderSettings();
  await click(screen.getByRole("button", { name: "Manage" }));
  await click(screen.getByRole("button", { name: "Remove" }));

  expect(await screen.findByRole("alert")).toHaveTextContent("The provider is still configured");
  expect(loadProviders()).toEqual([provider]);
  const remove = screen.getByRole("button", { name: "Remove" });
  expect(remove).toBeEnabled();
  await click(remove);
  await waitFor(() => expect(loadProviders()).toEqual([]));

  expect(clear.mock.calls).toEqual([
    [await endpointProviderKeyName(provider.id, provider.baseUrl)],
    [await endpointProviderKeyName(provider.id, provider.baseUrl)],
  ]);
  expect(screen.queryByRole("alert")).toBeNull();
});

it("can retry clearing a key from Manage while keeping the provider", async () => {
  clear.mockRejectedValueOnce(new Error("vault unavailable"));
  await renderSettings();
  const toggle = screen.getByRole("switch", { name: provider.name });
  await waitFor(() => expect(toggle).toBeChecked());
  await click(toggle);
  expect(await screen.findByRole("alert")).toHaveTextContent("Clear key to retry");

  await click(screen.getByRole("button", { name: "Manage" }));
  await click(screen.getByRole("button", { name: "Clear key" }));

  expect(await screen.findByText("Provider key cleared.")).toHaveAttribute("role", "status");
  expect(loadProviders()).toEqual([provider]);
  expect(clear.mock.calls).toEqual([
    [await endpointProviderKeyName(provider.id, provider.baseUrl)],
    [await endpointProviderKeyName(provider.id, provider.baseUrl)],
  ]);
});

it("retains an unsaved provider and retries its credential under the same identity", async () => {
  save.mockRejectedValueOnce(new Error("vault unavailable"));
  await fillNewProvider();
  await submitProvider();

  expect(await screen.findByRole("alert")).toHaveTextContent("Could not save the provider");
  expect(loadProviders()).toEqual([provider]);
  expect(screen.getByLabelText("API key")).toHaveValue("fixture-key");
  await submitProvider();
  await waitFor(() => expect(screen.queryByLabelText("API key")).toBeNull());

  expect(save).toHaveBeenCalledTimes(2);
  expect(loadProviders()).toHaveLength(2);
  const created = loadProviders().find((entry) => entry.name === "Retry Provider")!;
  expect(save.mock.calls).toEqual([
    [await endpointProviderKeyName(created.id, created.baseUrl), "fixture-key"],
    [await endpointProviderKeyName(created.id, created.baseUrl), "fixture-key"],
  ]);
});

it("reopens a pending provider after catalogue storage fails and reuses the saved key", async () => {
  await fillNewProvider();
  const current = localStorage.getItem(CATALOGUE_KEY);
  rejectNextWrite(CATALOGUE_KEY);
  await submitProvider();

  expect(await screen.findByRole("alert")).toHaveTextContent("Could not save provider settings");
  expect(loadProviders()).toEqual([provider]);
  expect(localStorage.getItem(CATALOGUE_KEY)).toBe(current);
  const pending = localStorage.getItem(DRAFT_KEY);
  expect(pending).not.toBeNull();
  expect(pending).not.toContain("fixture-key");
  expect(screen.getByLabelText("API key")).toHaveValue("");

  cleanup();
  await renderSettings();
  expect(screen.getByRole("status")).toHaveTextContent("Finish saving the pending provider");
  expect(screen.getByLabelText("Name")).toHaveValue("Retry Provider");
  expect(screen.getByLabelText("API key")).toHaveValue("");
  await submitProvider();
  await waitFor(() => expect(screen.queryByLabelText("API key")).toBeNull());

  expect(save).toHaveBeenCalledTimes(1);
  const created = loadProviders().find((entry) => entry.name === "Retry Provider")!;
  const key = await endpointProviderKeyName(created.id, created.baseUrl);
  expect(save).toHaveBeenCalledWith(key, "fixture-key");
  expect(has).toHaveBeenCalledWith(key);
  expect(JSON.parse(localStorage.getItem(CATALOGUE_KEY)!)).toEqual([provider, created]);
  expect(localStorage.getItem(DRAFT_KEY)).toBeNull();
});

it("keeps the pending record until cancellation clears its exact credential", async () => {
  await fillNewProvider();
  rejectNextWrite(CATALOGUE_KEY);
  await submitProvider();
  await screen.findByRole("alert");
  const pending = localStorage.getItem(DRAFT_KEY);
  expect(pending).not.toBeNull();
  const owned = save.mock.calls[0][0];

  clear.mockRejectedValueOnce(new Error("vault unavailable"));
  await click(screen.getByRole("button", { name: "Cancel" }));
  expect(await screen.findByRole("alert")).toHaveTextContent("Could not discard the provider draft");
  expect(localStorage.getItem(DRAFT_KEY)).toBe(pending);
  await click(screen.getByRole("button", { name: "Cancel" }));
  await waitFor(() => expect(screen.queryByLabelText("API key")).toBeNull());

  expect(clear.mock.calls).toEqual([[owned], [owned]]);
  expect(owned).not.toBe(providerKeyName(provider.id));
  expect(localStorage.getItem(DRAFT_KEY)).toBeNull();
  expect(loadProviders()).toEqual([provider]);
});

it("stops before calling the vault when the recovery record cannot be written", async () => {
  await fillNewProvider();
  rejectNextWrite(DRAFT_KEY);
  await submitProvider();
  expect(await screen.findByRole("alert")).toHaveTextContent("Could not save the provider");
  expect(save).not.toHaveBeenCalled();
  expect(localStorage.getItem(DRAFT_KEY)).toBeNull();
  expect(loadProviders()).toEqual([provider]);
  expect(screen.getByLabelText("API key")).toHaveValue("fixture-key");
  await click(screen.getByRole("button", { name: "Cancel" }));
  expect(clear).not.toHaveBeenCalled();
});

it("does not promote a recovered draft when its key never reached the vault", async () => {
  await fillNewProvider();
  save.mockRejectedValueOnce(new Error("vault unavailable"));
  await submitProvider();
  await screen.findByRole("alert");
  cleanup();
  has.mockResolvedValue(false);
  await renderSettings();
  await submitProvider();
  expect(await screen.findByRole("alert")).toHaveTextContent("Enter the API key");
  expect(loadProviders()).toEqual([provider]);
  expect(localStorage.getItem(DRAFT_KEY)).not.toBeNull();
});

it("leaves the credential alone when the provider was committed outside the renderer cache", async () => {
  await fillNewProvider();
  rejectNextWrite(CATALOGUE_KEY);
  await submitProvider();
  await screen.findByRole("alert");
  const pending = JSON.parse(localStorage.getItem(DRAFT_KEY)!) as { id: string };
  localStorage.setItem(
    CATALOGUE_KEY,
    JSON.stringify([provider, { ...provider, id: pending.id, name: "Committed provider" }]),
  );
  expect(loadProviders()).toEqual([provider]);
  await click(screen.getByRole("button", { name: "Cancel" }));

  expect(clear).not.toHaveBeenCalled();
  cleanup();
  await renderSettings();
  expect(screen.queryByLabelText("API key")).toBeNull();
});

it("shows the network policy for the tested URL and clears it when the URL changes", async () => {
  await fillNewProvider();
  await click(screen.getByRole("button", { name: "Check network access" }));
  expect(reachability).toHaveBeenCalledWith("https://retry.invalid/v1", true);
  expect(screen.getByRole("status")).toHaveTextContent("Network policy allows this URL");
  fireEvent.change(screen.getByLabelText("Base URL"), {
    target: { value: "https://other.invalid/v1" },
  });
  expect(screen.queryByText(/Network policy allows this URL/)).toBeNull();
});

it("requires a credential for an edited destination and never migrates the old key to it", async () => {
  const oldKey = await endpointProviderKeyName(provider.id, provider.baseUrl);
  has.mockImplementation(async (key: string) => key === oldKey);
  await renderSettings();
  await waitFor(() => expect(screen.getByRole("switch", { name: provider.name })).toBeChecked());
  await click(screen.getByRole("button", { name: "Manage" }));
  const next = "https://other.invalid/tenant/v1";
  fireEvent.change(screen.getByLabelText("Base URL"), { target: { value: next } });
  await click(screen.getByRole("button", { name: "Save provider" }));
  const nextKey = await endpointProviderKeyName(provider.id, next);
  await waitFor(() => expect(has).toHaveBeenCalledWith(nextKey));
  expect(screen.getByRole("switch", { name: provider.name })).not.toBeChecked();
  expect(save).not.toHaveBeenCalled();
});
