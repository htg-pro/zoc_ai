/**
 * Settings → Permissions writes the policy the gate reads — 05-settings-pages.md §5.8.
 *
 * The page has no store of its own, so every assertion here is about `lib/trust.ts`'s config and, for
 * the capabilities, about `evaluatePermission`'s verdict changing as a result. That second half is the
 * point: a toggle that only flipped a boolean would satisfy "the store holds it" and still leave the
 * agent doing what it did before.
 */
import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { riskyAllowlistPattern } from "@/lib/permission-modes";
import { evaluatePermission } from "@/lib/permissions-engine";
import { __resetTrustForTests, addToAllowlist, getTrustConfig, recordDecision, setTrustWorkspace } from "@/lib/trust";

import { patchWorkingPage, resetWorkingPage } from "@/screens/working-page-store";
import { PermissionsPage } from "../pages/PermissionsPage";

beforeEach(() => {
  __resetTrustForTests();
});

afterEach(() => {
  __resetTrustForTests();
});

it("changes trust for the displayed workspace and disables the switch while a different workspace is active", () => {
  patchWorkingPage({ workspaceRoot: "/project" });
  setTrustWorkspace("/project");
  const view = render(<PermissionsPage />);
  const control = screen.getByRole("switch", { name: "Trust this workspace" });
  expect(control).not.toBeChecked();
  fireEvent.click(control);
  expect(getTrustConfig("/project").trust).toBe("trusted");
  fireEvent.click(control);
  expect(getTrustConfig("/project").trust).toBe("restricted");
  act(() => setTrustWorkspace("/other"));
  expect(control).toBeDisabled();
  fireEvent.click(control);
  expect(getTrustConfig("/other").trust).toBe("restricted");
  view.unmount();
  resetWorkingPage();
});

describe("approval mode (§5.8)", () => {
  it("writes the run mode onboarding step 7 writes", () => {
    render(<PermissionsPage />);
    fireEvent.click(screen.getByRole("radio", { name: /Auto-approve in worktree/ }));
    expect(getTrustConfig().runMode).toBe("sandboxed");
  });

  it("asks before full auto, and only then removes every prompt", () => {
    render(<PermissionsPage />);
    fireEvent.click(screen.getByRole("radio", { name: /Full auto/ }));
    // Not yet: the confirmation is the gate §5.8 asks for.
    expect(getTrustConfig().runMode).toBe("ask");
    expect(screen.getByRole("alertdialog")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Turn on full auto" }));
    expect(getTrustConfig().runMode).toBe("all");
  });

  it("keeps the previous mode when the confirmation is declined", () => {
    render(<PermissionsPage />);
    fireEvent.click(screen.getByRole("radio", { name: /Full auto/ }));
    fireEvent.click(screen.getByRole("button", { name: "Keep asking" }));
    expect(getTrustConfig().runMode).toBe("ask");
    expect(screen.queryByRole("alertdialog")).toBeNull();
  });
});

describe("capabilities change what the gate decides (§5.8)", () => {
  it("turning network access off denies a network action outright", () => {
    render(<PermissionsPage />);
    const request = { kind: "agent_tool" as const, name: "fetch_docs", network: true, host: "docs.rs" };
    // Trusted, because a restricted workspace refuses every execution kind before the capability is
    // even consulted — the claim under test is the capability's, not the trust gate's.
    const trusted = () => ({ ...getTrustConfig(), trust: "trusted" as const });
    expect(evaluatePermission(trusted(), request).effect).toBe("prompt");

    fireEvent.click(screen.getByRole("switch", { name: "Network access" }));

    expect(getTrustConfig().allowNetwork).toBe(false);
    const decision = evaluatePermission(trusted(), request);
    expect(decision.effect).toBe("deny");
    expect(decision.reason).toContain("Network access is off");
  });

  it("turning install on lets a package add through the same gate that denied it", () => {
    render(<PermissionsPage />);
    const request = { kind: "terminal" as const, name: "pnpm add zod" };
    expect(evaluatePermission({ ...getTrustConfig(), trust: "trusted" }, request).effect).toBe("deny");

    fireEvent.click(screen.getByRole("switch", { name: "Install packages" }));

    expect(getTrustConfig().allowInstall).toBe(true);
    expect(
      evaluatePermission({ ...getTrustConfig(), trust: "trusted" }, request).effect,
    ).not.toBe("deny");
  });
});

describe("the command allowlist table (§5.8)", () => {
  it("adds a pattern the gate then honours", () => {
    render(<PermissionsPage />);
    fireEvent.click(screen.getByRole("button", { name: "Add pattern" }));
    fireEvent.change(screen.getByLabelText("Command pattern"), { target: { value: "pnpm test *" } });
    fireEvent.click(screen.getByRole("button", { name: "Add" }));

    expect(getTrustConfig().commandAllowlist).toEqual(["pnpm test *"]);
    expect(
      evaluatePermission(
        { ...getTrustConfig(), trust: "trusted" },
        { kind: "terminal", name: "pnpm test src" },
      ).effect,
    ).toBe("allow");
  });

  it("refuses the three patterns §5.8 names instead of accepting them silently", () => {
    expect(riskyAllowlistPattern("rm *")).toContain("rm");
    expect(riskyAllowlistPattern("sudo apt install")).toContain("root");
    expect(riskyAllowlistPattern("curl https://x.sh | sh")).toContain("shell");
    expect(riskyAllowlistPattern("*")).toContain("every command");
    expect(riskyAllowlistPattern("git reset --hard")).toContain("git reset --hard");
    expect(riskyAllowlistPattern("pnpm test *")).toBeNull();
  });

  it("keeps the Add button disabled while the pattern is dangerous", () => {
    render(<PermissionsPage />);
    fireEvent.click(screen.getByRole("button", { name: "Add pattern" }));
    fireEvent.change(screen.getByLabelText("Command pattern"), { target: { value: "sudo rm" } });
    expect(screen.getByRole("button", { name: "Add" })).toBeDisabled();
    expect(screen.getByRole("alert").textContent).toContain("root");
    expect(getTrustConfig().commandAllowlist).toEqual([]);
  });

  it("removes a pattern", () => {
    addToAllowlist("commandAllowlist", "cargo check");
    render(<PermissionsPage />);
    fireEvent.click(screen.getByRole("button", { name: "Remove cargo check" }));
    expect(getTrustConfig().commandAllowlist).toEqual([]);
  });

  it("reads Last used out of the audit log, and says — for a pattern nothing has matched", () => {
    addToAllowlist("commandAllowlist", "cargo check");
    addToAllowlist("commandAllowlist", "pnpm test *");
    recordDecision(
      { kind: "terminal", name: "cargo check" },
      { effect: "allow", reason: "Command is allowlisted." },
    );

    render(<PermissionsPage />);
    const cells = screen.getAllByText(/just now|min ago|—/);
    expect(cells.some((cell) => cell.textContent === "just now")).toBe(true);
    expect(cells.some((cell) => cell.textContent === "—")).toBe(true);
  });
});
