/**
 * The eight-step machine's two claims — 03-onboarding.md §3.0.
 *
 * "Every step is reachable by URL" is a claim about {@link routeFor}/{@link stepFromRoute} being
 * inverses, and it is asserted over the whole step list rather than a sample: a step someone adds
 * without a slug fails here rather than 404-ing in the flow.
 *
 * The second claim is the hole in the middle. `download` is not a step of its own when nothing is
 * downloading, and {@link walkFrom} is where the flow steps over it — in both directions, which is
 * the part a forward-only guard gets wrong.
 */
import { describe, expect, it } from "vitest";

import {
  ONBOARDING_STEPS,
  PIP_COUNT,
  pipStates,
  routeFor,
  stepFromRoute,
  walkFrom,
} from "../steps";

describe("every step is reachable by URL (§3.0)", () => {
  it("round-trips each step through its own route", () => {
    for (const step of ONBOARDING_STEPS) {
      expect(stepFromRoute(routeFor(step)), step).toBe(step);
      // A trailing slash is what a hand-typed URL has half the time.
      expect(stepFromRoute(`${routeFor(step)}/`), step).toBe(step);
    }
  });

  it("resolves the bare route to the first step and refuses to guess at a bad one", () => {
    expect(stepFromRoute("/onboarding")).toBe("welcome");
    // Not "welcome": silently rewriting a typo would lose a bookmark without saying so.
    expect(stepFromRoute("/onboarding/hardwear")).toBeNull();
    expect(stepFromRoute("/dev/primitives")).toBeNull();
    expect(stepFromRoute("")).toBeNull();
    // Not ours despite the prefix — the segment has to match, not merely start the same way.
    expect(stepFromRoute("/onboarding-old/welcome")).toBeNull();
  });
});

describe("the download step is skipped when there is no download (§3.3, §3.4)", () => {
  it("steps over it in both directions", () => {
    expect(walkFrom("model", 1, false)).toBe("runtime");
    expect(walkFrom("runtime", -1, false)).toBe("model");
  });

  it("visits it once something is downloading", () => {
    expect(walkFrom("model", 1, true)).toBe("download");
    expect(walkFrom("runtime", -1, true)).toBe("download");
  });

  it("does not wrap at either end", () => {
    expect(walkFrom("welcome", -1, false)).toBeNull();
    expect(walkFrom("ready", 1, false)).toBeNull();
  });

  it("reaches every other step by walking the flow", () => {
    // The walk is what Back and Continue call, so a step no walk can reach is a step with no way in.
    const walked = new Set(["welcome"]);
    let step = ONBOARDING_STEPS[0]!;
    for (;;) {
      const next = walkFrom(step, 1, true);
      if (next === null) break;
      walked.add(next);
      step = next;
    }
    expect([...walked].sort()).toEqual([...ONBOARDING_STEPS].sort());
  });
});

describe("the bar's pips", () => {
  it("lights the same pip for Model and Downloading", () => {
    // Not an off-by-one: the export draws seven dots for eight frames because the download is what
    // picking a model does, not a stage of its own.
    expect(pipStates("download")).toEqual(pipStates("model"));
    expect(pipStates("welcome")).toHaveLength(PIP_COUNT);
  });

  it("gives every step exactly one current pip", () => {
    for (const step of ONBOARDING_STEPS) {
      expect(pipStates(step).filter((state) => state === "current"), step).toHaveLength(1);
    }
  });
});
