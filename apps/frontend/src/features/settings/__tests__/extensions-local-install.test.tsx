import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { strToU8, zipSync } from "fflate";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  __resetPluginHostForTests,
  getPlugins,
  installPlugin,
  setPluginEnabled,
} from "@/lib/plugins";
import { ExtensionsPage } from "../pages/ExtensionsPage";

const manifest = {
  id: "local.example",
  name: "Local Example",
  version: "1.0.0",
  main: "index.js",
  contributes: { commands: [{ id: "local.hello", title: "Local Hello" }] },
};
const code = "zoc.commands.register('local.hello', () => zoc.ui.showMessage('Hello'));";

beforeEach(() => {
  const values = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => {
      values.set(key, value);
    },
    removeItem: (key: string) => {
      values.delete(key);
    },
  });
  __resetPluginHostForTests();
});
afterEach(() => {
  vi.restoreAllMocks();
  __resetPluginHostForTests();
  vi.unstubAllGlobals();
});

function choose(bytes: Uint8Array, name = "extension.zip") {
  const file = new File([new Uint8Array(bytes)], name);
  Object.defineProperty(file, "arrayBuffer", {
    value: vi.fn(async () =>
      bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
    ),
  });
  fireEvent.change(screen.getByLabelText("Local extension archive"), { target: { files: [file] } });
  return file;
}

it("previews a bounded local archive and installs worker code only after the explicit action", async () => {
  render(<ExtensionsPage />);
  choose(
    zipSync({ "manifest.json": strToU8(JSON.stringify(manifest)), "index.js": strToU8(code) }),
  );
  expect(
    await screen.findByText(
      "Includes worker code. Installing activates the extension; workspace actions remain permission checked.",
    ),
  ).toBeInTheDocument();
  expect(getPlugins()).toEqual([]);
  expect(screen.getByText("commands: Local Hello")).toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "Install extension" }));
  expect(await screen.findByRole("status")).toHaveTextContent(
    "Local Example was installed and saved",
  );
  expect(getPlugins()[0]).toMatchObject({ code, source: "zip", enabled: true });
  act(() => {
    __resetPluginHostForTests();
    expect(getPlugins()[0].manifest.id).toBe(manifest.id);
  });
});

it("shows malformed archive errors without installing or changing saved records", async () => {
  render(<ExtensionsPage />);
  choose(strToU8("{broken"), "manifest.json");
  expect(await screen.findByRole("alert")).toHaveTextContent("Manifest is not valid JSON");
  expect(getPlugins()).toEqual([]);
  expect(localStorage.getItem("zoc.plugins")).toBeNull();
});

it("rejects oversized files before reading their contents", async () => {
  render(<ExtensionsPage />);
  const file = new File([], "large.zip");
  const read = vi.fn();
  Object.defineProperty(file, "size", { value: 10 * 1024 * 1024 + 1 });
  Object.defineProperty(file, "arrayBuffer", { value: read });
  fireEvent.change(screen.getByLabelText("Local extension archive"), { target: { files: [file] } });
  expect(await screen.findByRole("alert")).toHaveTextContent("10 MiB limit");
  expect(read).not.toHaveBeenCalled();
});
it("refuses a partially valid manifest instead of installing only its valid contribution", async () => {
  render(<ExtensionsPage />);
  choose(
    strToU8(
      JSON.stringify({
        ...manifest,
        contributes: { commands: [{ id: "local.hello", title: "Hello" }, { id: "local.invalid" }] },
      }),
    ),
    "manifest.json",
  );
  expect(await screen.findByRole("alert")).toHaveTextContent('requires "id" and "title"');
  expect(screen.queryByRole("button", { name: "Install extension" })).not.toBeInTheDocument();
  expect(getPlugins()).toEqual([]);
});

it("reports failed preference saves in the mounted page and retries the disabled state", async () => {
  installPlugin(manifest, "zip", code);
  render(<ExtensionsPage />);
  const write = vi.spyOn(localStorage, "setItem").mockImplementation(() => {
    throw new Error("Full storage");
  });
  act(() => setPluginEnabled(manifest.id, false));
  expect(screen.getByRole("alert")).toHaveTextContent(
    "restarting may restore the previous settings",
  );
  write.mockRestore();
  fireEvent.click(screen.getByRole("button", { name: "Retry saving extensions" }));
  await waitFor(() => expect(screen.queryByRole("alert")).not.toBeInTheDocument());
  act(() => {
    __resetPluginHostForTests();
    expect(getPlugins()[0].enabled).toBe(false);
  });
});

it("keeps unreadable records and offers a mounted retry instead of an enabled installer", async () => {
  localStorage.setItem("zoc.plugins", "{torn");
  render(<ExtensionsPage />);
  expect(screen.getByRole("alert")).toHaveTextContent("original records were preserved");
  expect(screen.getByRole("button", { name: "Choose local extension" })).toBeDisabled();
  localStorage.removeItem("zoc.plugins");
  fireEvent.click(screen.getByRole("button", { name: "Retry loading extensions" }));
  await waitFor(() =>
    expect(screen.getByRole("button", { name: "Choose local extension" })).toBeEnabled(),
  );
});

it("removes an installed extension through its mounted details and persists the removal", () => {
  installPlugin(manifest, "zip", code);
  render(<ExtensionsPage />);
  fireEvent.click(screen.getByRole("button", { name: "Details" }));
  fireEvent.click(screen.getByRole("button", { name: "Remove extension" }));
  expect(screen.getByText("No extensions installed")).toBeInTheDocument();
  act(() => {
    __resetPluginHostForTests();
    expect(getPlugins()).toEqual([]);
  });
});
