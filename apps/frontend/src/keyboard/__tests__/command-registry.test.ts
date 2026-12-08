import { describe, expect, it, vi } from "vitest";
import {
  bindCommands,
  commandAvailability,
  commandsForPalette,
  executeCommand,
  setContributedCommands,
} from "../command-registry";
const environment = () => ({ handlers: {}, snapshot: {} });
describe("shared mounted command registry", () => {
  it("keeps owner bindings live and returns to the earlier owner on cleanup", async () => {
    const first = vi.fn();
    const second = vi.fn();
    const unbindFirst = bindCommands([
      { id: "editor.save", label: "Save", run: first, unavailable: () => null },
    ]);
    const unbindSecond = bindCommands([
      { id: "editor.save", label: "Save", run: second, unavailable: () => null },
    ]);
    expect(await executeCommand("editor.save", environment)).toEqual({ status: "executed" });
    expect(second).toHaveBeenCalledOnce();
    expect(first).not.toHaveBeenCalled();
    unbindSecond();
    await executeCommand("editor.save", environment);
    expect(first).toHaveBeenCalledOnce();
    unbindFirst();
    expect(commandAvailability("editor.save", environment()).available).toBe(false);
  });
  it("rechecks a changed editor blocker at execution time", async () => {
    let reason: string | null = null;
    const run = vi.fn();
    const cleanup = bindCommands([
      { id: "editor.save", label: "Save", run, unavailable: () => reason },
    ]);
    expect(commandAvailability("editor.save", environment()).available).toBe(true);
    reason = "Disk changed";
    expect(await executeCommand("editor.save", environment)).toMatchObject({
      status: "blocked",
      availability: { reason: "Disk changed" },
    });
    expect(run).not.toHaveBeenCalled();
    cleanup();
  });
  it("routes enabled worker contributions and removes them on worker shutdown", async () => {
    const run = vi.fn();
    setContributedCommands([
      { id: "fixture.custom", title: "Fixture command", category: "Extension", run },
    ]);
    expect(commandsForPalette()).toContainEqual({
      id: "fixture.custom",
      label: "Fixture command",
      extension: true,
    });
    await executeCommand("fixture.custom", environment);
    expect(run).toHaveBeenCalledOnce();
    setContributedCommands([]);
    expect((await executeCommand("fixture.custom", environment)).status).toBe("blocked");
  });
  it("refuses extensions that shadow built-in commands", () => {
    expect(() =>
      setContributedCommands([
        { id: "chat.submit", title: "Override", category: "Extension", run: vi.fn() },
      ]),
    ).toThrow("built-in");
  });
});
