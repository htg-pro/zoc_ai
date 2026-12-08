import { describe, expect, it, vi } from "vitest";

import { SHORTCUTS } from "@/keyboard/shortcuts";
import { DEFAULT_PERMISSION_CONFIG, evaluatePermission } from "@/lib/permissions-engine";

import {
  CAPABILITY_ACTIONS,
  capabilityAvailability,
  capabilityById,
  runCapability,
  type CapabilityActionId,
  type CapabilityEnvironment,
  type CapabilityServiceId,
  type CapabilitySnapshot,
} from "../registry";

function verified(
  service: CapabilityServiceId,
  ...supportedActions: CapabilityActionId[]
): CapabilitySnapshot {
  return {
    services: {
      [service]: { status: "ready", verifiedBy: "test service response", supportedActions },
    },
  };
}

describe("mounted action availability", () => {
  it("covers shortcut IDs without duplicate action IDs", () => {
    const ids = CAPABILITY_ACTIONS.map((action) => action.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const shortcut of SHORTCUTS)
      expect(capabilityById(shortcut.id), shortcut.id).toBeDefined();
  });

  it("requires an actual handler even when the owning service supports the action", () => {
    expect(
      capabilityAvailability("chat.submit", {
        handlers: {},
        snapshot: verified("runtime", "chat.submit"),
      }),
    ).toMatchObject({ available: false, code: "missing-handler" });
  });

  it("allows a mounted UI action without a runtime service", () => {
    expect(
      capabilityAvailability("sidebar.toggle", {
        handlers: { "sidebar.toggle": vi.fn() },
        snapshot: {},
      }),
    ).toEqual({ available: true });
  });

  it("does not infer service support from a handler or process health", () => {
    const handlers = { "chat.submit": vi.fn() };
    expect(capabilityAvailability("chat.submit", { handlers, snapshot: {} })).toMatchObject({
      available: false,
      code: "service-unverified",
    });
    expect(
      capabilityAvailability("chat.submit", { handlers, snapshot: verified("runtime") }),
    ).toMatchObject({ available: false, code: "unsupported" });
    expect(
      capabilityAvailability("chat.submit", {
        handlers,
        snapshot: {
          services: {
            runtime: { status: "ready", verifiedBy: "", supportedActions: ["chat.submit"] },
          },
        },
      }),
    ).toMatchObject({ available: false, code: "service-unverified" });
  });

  it("preserves the owning service's unavailable reason", () => {
    expect(
      capabilityAvailability("knowledge.search", {
        handlers: { "knowledge.search": vi.fn() },
        snapshot: {
          services: {
            workspace: { status: "unavailable", reason: "Workspace index is not loaded." },
          },
        },
      }),
    ).toEqual({
      available: false,
      code: "service-unavailable",
      reason: "Workspace index is not loaded.",
    });
  });

  it("does not let a ready service override a current run or selection blocker", () => {
    expect(
      capabilityAvailability("chat.interrupt", {
        handlers: { "chat.cancel": vi.fn() },
        snapshot: {
          ...verified("runtime", "chat.cancel"),
          blockers: { "chat.cancel": "No run is active." },
        },
      }),
    ).toEqual({ available: false, code: "blocked", reason: "No run is active." });
  });

  it("requires permissions for the actual privileged target", () => {
    const snapshot = verified("runtime", "tasks.run");
    const handlers = { "tasks.run": vi.fn() };
    expect(capabilityAvailability("tasks.run", { handlers, snapshot })).toMatchObject({
      available: false,
      code: "permission-unverified",
    });

    const request = { kind: "task" as const, name: "pnpm test" };
    const permission = vi.fn((target) => evaluatePermission(DEFAULT_PERMISSION_CONFIG, target));
    expect(
      capabilityAvailability("tasks.run", {
        handlers,
        snapshot: {
          ...snapshot,
          permissionRequests: { "tasks.run": request },
          evaluatePermission: permission,
        },
      }),
    ).toMatchObject({ available: false, code: "permission-denied" });
    expect(permission).toHaveBeenCalledWith(request, "tasks.run");
  });

  it("keeps required approval unavailable instead of treating prompt as allow", () => {
    expect(
      capabilityAvailability("tasks.run", {
        handlers: { "tasks.run": vi.fn() },
        snapshot: {
          ...verified("runtime", "tasks.run"),
          permissionRequests: { "tasks.run": { kind: "task", name: "pnpm build" } },
          evaluatePermission: (request) =>
            evaluatePermission({ ...DEFAULT_PERMISSION_CONFIG, trust: "trusted" }, request),
        },
      }),
    ).toMatchObject({ available: false, code: "approval-required" });
  });

  it("fails closed when the permission evaluator fails", () => {
    expect(
      capabilityAvailability("editor.save", {
        handlers: { "editor.save": vi.fn() },
        snapshot: {
          ...verified("editor", "editor.save"),
          permissionRequests: {
            "editor.save": { kind: "fs", name: "write", target: "src/app.ts" },
          },
          evaluatePermission: () => {
            throw new Error("Permission store unavailable");
          },
        },
      }),
    ).toMatchObject({ available: false, code: "permission-unverified" });
  });
});

describe("guarded execution", () => {
  it("rechecks current permissions after an available action was displayed", async () => {
    const run = vi.fn();
    let trusted = true;
    const environment: CapabilityEnvironment = {
      handlers: { "tasks.run": run },
      snapshot: {
        ...verified("runtime", "tasks.run"),
        permissionRequests: { "tasks.run": { kind: "task", name: "pnpm build" } },
        evaluatePermission: (request) =>
          evaluatePermission(
            {
              ...DEFAULT_PERMISSION_CONFIG,
              trust: trusted ? "trusted" : "restricted",
              runMode: "all",
            },
            request,
          ),
      },
    };
    expect(capabilityAvailability("tasks.run", environment)).toEqual({ available: true });
    trusted = false;
    expect(await runCapability("tasks.run", () => environment)).toMatchObject({
      status: "blocked",
    });
    expect(run).not.toHaveBeenCalled();
  });

  it("executes a keyboard alias using canonical service evidence and handler", async () => {
    const run = vi.fn();
    expect(
      await runCapability("chat.send", () => ({
        handlers: { "chat.submit": run },
        snapshot: verified("runtime", "chat.submit"),
      })),
    ).toEqual({ status: "executed" });
    expect(run).toHaveBeenCalledTimes(1);
  });

  it("reports an asynchronous action failure without claiming success", async () => {
    expect(
      await runCapability("session.new", () => ({
        handlers: {
          "session.new": async () => {
            throw new Error("Session storage is unavailable.");
          },
        },
        snapshot: {},
      })),
    ).toEqual({ status: "failed", reason: "Session storage is unavailable." });
  });

  it("binds legacy extension controls to the runtime's isolated command capability", async () => {
    const run = vi.fn();
    expect(
      await runCapability("plugins.run", () => ({
        handlers: { "extensions.command": run },
        snapshot: {
          ...verified("runtime", "extensions.command"),
          permissionRequests: { "extensions.command": { kind: "terminal", name: "echo" } },
          evaluatePermission: () => ({
            effect: "allow",
            reason: "Workspace policy allows admission; the runtime still requires exact approval.",
          }),
        },
      })),
    ).toEqual({ status: "executed" });
    expect(run).toHaveBeenCalledTimes(1);
  });
});
