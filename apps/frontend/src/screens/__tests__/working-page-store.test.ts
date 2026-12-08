import { describe, expect, it } from "vitest";

import { readyStatus } from "./llama-status";

import {
  APPROVALS_LABEL,
  EFFORT_CHOICES,
  effortEnabled,
  effortField,
  mentionToken,
  patchWorkingPage,
  readWorkingPage,
  resetWorkingPage,
  runGate,
  withMention,
  workspaceLabel,
  type Attachment,
  type WorkingPageData,
} from "@/screens/working-page-store";

/* The Working Page's derivations — 02-main-screens.md §2.2.
 *
 * Every claim here is one the screen cannot make for itself: whether the send button is
 * live, what the request's `reasoningEffort` will be, and whether an attachment can
 * actually reach the Gateway. All three are wrong in the same silent way — the surface
 * still renders, it just sends the wrong thing — which is why they are pure functions
 * with a test rather than expressions inside JSX.
 */

/** A page that would send, so each case can break exactly one thing. */
function ready(patch: Partial<WorkingPageData> = {}): WorkingPageData {
  resetWorkingPage();
  patchWorkingPage({
    prompt: "ship it",
    workspaceRoot: "/home/dev/archivezip",
    model: {
      provider: "llamacpp",
      model: "qwen3-coder-30b",
      label: "qwen3-coder-30b",
      baseUrl: null,
    },
    llamaStatus: readyStatus({ port: 8081, base_url: "http://127.0.0.1:8081" }),
    ...patch,
  });
  return readWorkingPage();
}

describe("working page derivations", () => {
  it("opens the gate only when a ready model, a workspace and a prompt are all there", () => {
    expect(runGate(ready())).toEqual({ canStart: true });

    // Clause 1 — an empty draft. Whitespace is empty too.
    expect(runGate(ready({ prompt: "   " }))).toMatchObject({ code: "invalid_request" });
    // Clause 4 — nothing selected.
    expect(runGate(ready({ model: null }))).toMatchObject({ code: "no_model_selected" });
    // Clause 6 — Agent mode needs a folder; Ask is the carve-out.
    expect(runGate(ready({ workspaceRoot: null }))).toMatchObject({ code: "no_workspace" });
    expect(runGate(ready({ workspaceRoot: null, mode: "ask" }))).toEqual({ canStart: true });
  });

  it("holds the gate shut while a submit is in flight", () => {
    // Reusing the concurrency clause rather than a second flag is what makes the
    // disabled send button say something instead of just not responding.
    expect(runGate(ready({ submitting: true }))).toMatchObject({ code: "run_active" });
  });

  it("refuses a local model the supervisor has not actually loaded", () => {
    // The single most tempting shortcut on this screen: a selection is not a
    // resident model, and "starting" is not "ready".
    const stopped = ready({
      llamaStatus: readyStatus({
        running: false,
        state: "stopped",
        base_url: null,
        loaded_model_id: null,
        loaded_model_path: null,
      }),
    });
    expect(runGate(stopped)).toMatchObject({ code: "no_model_ready" });
    expect(runGate(ready({ llamaStatus: null }))).toMatchObject({ code: "no_model_ready" });
  });

  it("sends no reasoning effort for a model that has no such parameter", () => {
    // A local GGUF takes none, so the chip is locked at Auto and the field is omitted
    // entirely — R17.4. `null` here would be a *sent* preference of "none".
    const local = ready();
    expect(effortEnabled(local)).toBe(false);
    expect(effortField(local)).toBeUndefined();
    expect(effortField(ready({ effort: "high" }))).toBeUndefined();

    const cloud = ready({
      model: { provider: "openai", model: "o4-mini", label: "o4-mini", baseUrl: "https://x/v1" },
      effort: "high",
    });
    expect(effortEnabled(cloud)).toBe(true);
    expect(effortField(cloud)).toBe("high");
    // "Auto" is the absence of a preference even where the model supports one.
    expect(effortField({ ...cloud, effort: "auto" })).toBeUndefined();
  });

  it("labels Auto as a choice rather than a level", () => {
    expect(EFFORT_CHOICES).toEqual(["auto", "low", "medium", "high"]);
    // The drawn approvals copy is the engine's own default, so the chip is true as
    // well as faithful.
    expect(APPROVALS_LABEL.ask).toBe("Default approvals");
  });

  it("makes a mention token that the Gateway's own regex will match", () => {
    const taken: Attachment[] = [];
    expect(mentionToken("run_pipeline.py", taken)).toBe("run_pipeline.py");
    // A space would end the token at `@my`, attaching nothing and leaving prose.
    expect(mentionToken("my notes.md", taken)).toBe("my-notes.md");
    expect(mentionToken("(draft).txt", taken)).toBe("draft-.txt");

    // Duplicates are resolved server-side by first-wins, so a second `app.py` from
    // another folder would silently attach the first one's contents.
    const one: Attachment[] = [{ token: "app.py", path: "/a/app.py", name: "app.py" }];
    expect(mentionToken("app.py", one)).toBe("app.py-2");
  });

  it("appends the mention with exactly one space", () => {
    expect(withMention("", "app.py")).toBe("@app.py");
    expect(withMention("look at", "app.py")).toBe("look at @app.py");
    expect(withMention("look at ", "app.py")).toBe("look at @app.py");
  });

  it("names the folder, and says so when there is none", () => {
    expect(workspaceLabel("/home/dev/archivezip")).toBe("archivezip");
    expect(workspaceLabel("/home/dev/archivezip/")).toBe("archivezip");
    expect(workspaceLabel(null)).toBe("Open a folder");
    expect(workspaceLabel("   ")).toBe("Open a folder");
  });
});
