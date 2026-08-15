/**
 * First run as a product — ui-rebuild UR3.1, UR3.2, UR3.3.
 *
 * The frame changed and the machine did not, which is the claim worth pinning: `wizard-steps.ts`'s
 * 19 existing tests pass unmodified, and the two additions here are pure functions the aside renders.
 *
 * The step *labels* are the app's own vocabulary, not the canvas's. `ob-01` lists Runtime / Model /
 * Workspace / Autonomy / Index, in that order; this wizard's order is welcome → workspace → model →
 * hardware → telemetry → ready. Borrowing the canvas's names for steps in a different sequence would
 * mislabel four of six, so the labels name what each step actually does.
 */
import { describe, expect, it } from "vitest";

import {
  CLOUD_PROVIDER_NAMES,
  INITIAL_WIZARD_STATE,
  WIZARD_STEPS,
  WIZARD_STEP_LABELS,
  advanceHint,
  canAdvance,
  chosenSoFar,
  continueConsequence,
  primaryActionLabel,
  type WizardState,
} from "../wizard-steps";

const at = (over: Partial<WizardState>): WizardState => ({ ...INITIAL_WIZARD_STATE, ...over });

describe("one error region per step (UR3.4)", () => {
  const reason = "listen tcp 127.0.0.1:8080: address already in use";

  it("does not restate a sidecar failure under the advance control", () => {
    // The banner above owns both the sentence and the Retry control. The hint's job is the disable,
    // so it points at that control instead of printing the same failure a second time.
    const hint = advanceHint({ kind: "failed", reason, retryable: true }, undefined);
    expect(hint).not.toContain(reason);
    expect(hint).toMatch(/retry/i);
  });

  it("says a wait is a wait, without repeating the banner's detail", () => {
    const hint = advanceHint({ kind: "waiting", reason, sinceMs: 0 }, undefined);
    expect(hint).not.toContain(reason);
    expect(hint).toMatch(/waiting/i);
  });

  it("passes the step's own refusal through untouched", () => {
    // Unrelated to the sidecar: "no model chosen yet" is this step's reason and the only one.
    expect(advanceHint({ kind: "idle" }, "Pick a model")).toBe("Pick a model");
    expect(advanceHint({ kind: "ready" }, undefined)).toBeUndefined();
  });
});

describe("the wizard's named step indicator (UR3.2)", () => {
  it("names every step, so no segment is anonymous", () => {
    for (const step of WIZARD_STEPS) {
      const label = WIZARD_STEP_LABELS[step];
      expect(label, step).toBeTruthy();
      expect(label.length, step).toBeGreaterThan(3);
    }
    // A label per step and no more: an extra key is a label for a step that does not exist, which
    // would render as a phantom entry in the aside.
    expect(Object.keys(WIZARD_STEP_LABELS)).toHaveLength(WIZARD_STEPS.length);
  });
});

describe("the wizard's chosen-so-far summary (UR3.1)", () => {
  it("reads pending before anything is chosen", () => {
    const rows = chosenSoFar(INITIAL_WIZARD_STATE);
    expect(rows.map((row) => row.label)).toEqual(["Workspace", "Model", "Telemetry"]);
    expect(rows.every((row) => row.pending)).toBe(true);
  });

  it("keeps its row count constant as choices land", () => {
    // A summary that grows by a line per step is one the eye has to re-find every time.
    const before = chosenSoFar(INITIAL_WIZARD_STATE).length;
    const after = chosenSoFar(
      at({ step: "ready", workspace: "/w/repo", modelChoice: "local", modelPath: "/m/q.gguf" }),
    ).length;
    expect(after).toBe(before);
  });

  it("shows the canonical workspace and the model's derived name", () => {
    const rows = chosenSoFar(
      at({ workspace: "/w/repo/", modelChoice: "local", modelPath: "/models/qwen2.5-coder.gguf" }),
    );
    // Canonical, so the summary and what was persisted are the same string.
    expect(rows[0]).toMatchObject({ value: "/w/repo", pending: false });
    expect(rows[1]?.value).toContain("qwen2.5-coder");
  });

  it("says which half of a cloud choice is still missing", () => {
    expect(chosenSoFar(at({ modelChoice: "cloud", cloudProvider: "anthropic" }))[1]?.value).toBe(
      "anthropic · no key yet",
    );
    expect(
      chosenSoFar(at({ modelChoice: "cloud", cloudProvider: "anthropic", cloudKey: "sk-x" }))[1]
        ?.value,
    ).toBe("anthropic");
    expect(chosenSoFar(at({ modelChoice: "local" }))[1]?.value).toBe("local · no file yet");
  });

  it("reports telemetry only after the step that decides it", () => {
    // `telemetry: false` is the default, not an answer. Printing "off" on step 2 would claim the
    // user had answered a question they have not been asked.
    expect(chosenSoFar(at({ step: "model" }))[2]).toMatchObject({
      value: "not chosen yet",
      pending: true,
    });
    expect(chosenSoFar(at({ step: "ready" }))[2]).toMatchObject({ value: "off", pending: false });
    expect(chosenSoFar(at({ step: "ready", telemetry: true }))[2]?.value).toBe("on");
  });
});

/**
 * UR6.8 (task 8.5) — the primary action states its consequence rather than a bare verb.
 *
 * The assertions take the magnitude from the *input state* rather than from a copy of the expected
 * sentence, so a label that stopped naming the thing fails even if someone reworded it. What the
 * requirement forbids is the bare verb, not a particular phrasing.
 */
describe("the primary action states its consequence (UR6.8)", () => {
  /** The words the wizard used before 8.5, which are the ones UR6.8 calls bare. */
  const BARE = ["Continue", "Finish", "Next", "Skip", "OK", "Done"];

  it("names the folder the workspace step is about to open", () => {
    const label = primaryActionLabel(at({ step: "workspace", workspace: "/home/me/zoc-studio/" }));
    expect(label).toContain("zoc-studio");
    // The name, not the path: a full path in a button is unreadable at any width, and the aside's
    // summary already carries the canonical string.
    expect(label).not.toContain("/home/me");
    expect(BARE).not.toContain(label);
  });

  it("says that continuing with no folder is what it is", () => {
    // The step allows an empty path — it advances with no workspace bound and the agent stays
    // unavailable — so the consequence is in the label rather than behind the same word as the
    // opposite choice. Before 8.5 this state offered two controls, `Skip` and `Continue`, calling
    // one handler.
    const empty = primaryActionLabel(at({ step: "workspace" }));
    const chosen = primaryActionLabel(at({ step: "workspace", workspace: "/w/repo" }));
    expect(empty).toMatch(/without a workspace/i);
    expect(BARE).not.toContain(empty);
    expect(empty).not.toBe(chosen);
  });

  it("names the model the model step is about to load", () => {
    const label = primaryActionLabel(
      at({ step: "model", modelChoice: "local", modelPath: " /models/qwen2.5-coder-7b.gguf " }),
    );
    // The same derived name the aside's "Model" row shows, so the two cannot spell it differently.
    expect(label).toContain("qwen2.5-coder-7b");
    expect(label).not.toContain("/models");
    expect(label).toMatch(/load/i);
  });

  it("names the provider whose key it is about to store", () => {
    const openai = at({ step: "model", modelChoice: "cloud", cloudKey: "sk-x" });
    const anthropic = at({ ...openai, cloudProvider: "anthropic" });
    expect(primaryActionLabel(openai)).toContain(CLOUD_PROVIDER_NAMES.openai);
    expect(primaryActionLabel(anthropic)).toContain(CLOUD_PROVIDER_NAMES.anthropic);
    expect(primaryActionLabel(openai)).not.toBe(primaryActionLabel(anthropic));
  });

  it("keeps the bare verb only where the control is disabled or advances alone", () => {
    // The exemption is tied to the reason for it. A half-made model choice has no consequence to
    // state *and* cannot be pressed — `canAdvance` is what makes the bare word honest there.
    const half = at({ step: "model", modelChoice: "local" });
    expect(primaryActionLabel(half)).toBe("Continue");
    expect(canAdvance(half)).toBe(false);

    // The hardware step is the one enabled control that keeps it: its own consequence, a download,
    // is a separate button that carries its size ("Download · 4.7 GB", task 5.4). Every other step
    // is given a state in which its choice is complete, so a bare verb there would be a real gap.
    const settled = { workspace: "/w/repo", modelChoice: "cloud" as const, cloudKey: "sk-x" };
    const bareSteps = WIZARD_STEPS.filter((step) =>
      BARE.includes(primaryActionLabel(at({ step, ...settled }))),
    );
    expect(bareSteps).toEqual(["hardware"]);
  });

  it("gives every step a one-line label", () => {
    for (const step of WIZARD_STEPS) {
      const label = primaryActionLabel(at({ step }));
      expect(label.trim(), step).toBe(label);
      expect(label.length, step).toBeGreaterThan(3);
      expect(label, step).not.toContain("\n");
    }
  });
});

describe("the per-step On continue receipt (UR3.1, task 5.9)", () => {
  it("gives every step a concise consequence", () => {
    for (const step of WIZARD_STEPS) {
      const copy = continueConsequence(at({ step }));
      expect(copy.trim(), step).toBe(copy);
      expect(copy.length, step).toBeGreaterThan(20);
      expect(copy, step).not.toContain("\n");
    }
  });

  it("tracks the selected workspace and model rather than promising a generic continue", () => {
    expect(continueConsequence(at({ step: "workspace", workspace: "/w/archivezip" }))).toContain(
      "archivezip",
    );
    expect(
      continueConsequence(
        at({ step: "model", modelChoice: "local", modelPath: "/models/qwen.gguf" }),
      ),
    ).toContain("qwen");
    expect(continueConsequence(at({ step: "workspace" }))).toMatch(/unavailable/i);
  });

  it("states the telemetry choice before setup is committed", () => {
    expect(continueConsequence(at({ step: "telemetry", telemetry: false }))).toMatch(/off/i);
    expect(continueConsequence(at({ step: "telemetry", telemetry: true }))).toMatch(/allow/i);
  });
});
