/**
 * The chat home — zoc-agent-chat-rebuild R13.2, R13.3, R18.1, task 22.8; ui-rebuild UR13.3, UR13.4.
 *
 * Feature: zoc-agent-chat-rebuild, task 22.8 (R13.2, R13.3, R18.1).
 *
 * What a Session with no messages shows. The design canvas (`new_disgn/index.html`, frame `ch-01`)
 * replaces the old mark-and-three-chips with a greeting, one line saying where the model runs, and
 * three openers that each state what they will do — because this is the surface most sessions start
 * on and it was the one surface that said nothing about the machine it was running on.
 *
 * ## Why the greeting is the only serif in the product
 *
 * It is the single headline on a surface with no competing heading, which is the whole condition
 * under which the display stack is legible rather than decorative (`globals.css`'s note on
 * `--zoc-font-display`). A second serif line here and it stops reading as "this is the one thing".
 *
 * ## Why the subtitle names the model rather than describing the product
 *
 * "Nothing is sent anywhere" is true of a local model and false of a cloud one, and the canvas's own
 * copy makes that claim unconditionally. Stated per model instead: a local model gets the privacy
 * sentence it has earned, a cloud model gets its provider named, and a Session with no model gets
 * neither — it gets told to pick one.
 *
 * ## Why a missing key replaces the openers rather than sitting beside them
 *
 * R13.2 and R13.3 make key presence the submission gate, so with a cloud model selected and no key
 * every opener here is a button that cannot work. Offering all three beside a warning would be
 * offering three dead ends and one live one; the substitution makes the single available action the
 * only one on screen. The gate itself is `isSubmittable`, shared with the send control, so the home
 * surface and the composer cannot disagree about whether a Run could start.
 *
 * ## Why the openers insert rather than submit
 *
 * An opener fills the composer and leaves the caret there. The prompt is a starting point — the user
 * usually adds a file mention or narrows the question — and one that sent immediately would make the
 * common case "cancel the Run I did not mean to start".
 *
 * ## Why the openers stack instead of sitting in three columns
 *
 * This component renders at two widths: the right panel's ~350 px and the Assistant view's 768 px
 * measure (UR13.2). Three columns are unreadable at the first, and Tailwind's viewport breakpoints
 * cannot tell the two apart — the window is wide in both cases. One stacked layout that is correct
 * at both beats two layouts chosen by the wrong signal.
 */
import { ArrowUpRight, KeyRound } from "lucide-react";

import { cn } from "@/lib/utils";
import { ZocMark } from "./brand/ZocMark";
import { gateReasonOf, isSubmittable, type ModelChoice } from "./header/model-catalogue";
import { greetingFor, rootName, suggestionsFor } from "./panel-state";

export interface EmptyStateProps {
  workspaceRoot: string | null;
  /** The selected model. A cloud model with no key replaces the openers with key entry. */
  model: ModelChoice | null;
  /** Puts a suggestion in the composer. Never submits it. */
  onPick: (prompt: string) => void;
  /** Opens key entry for the blocked provider (R13.3). Absent for a read-only viewer. */
  onAddKey?: (provider: string) => void;
  /** Injected by tests and stories so the greeting can be asserted without freezing the clock. */
  now?: Date;
  className?: string;
}

/** The one line under the greeting: what the agent will run on, and what that means for the data. */
function subtitleFor(model: ModelChoice | null, root: string | null): string {
  const where = root === null ? "this workspace" : root;
  if (model === null) return `Pick a model to start work in ${where}.`;
  if (model.local) {
    return `Ask about ${where}, or describe a change. It runs on ${model.label} on this machine — no prompt or file leaves it.`;
  }
  return `Ask about ${where}, or describe a change. It runs on ${model.providerLabel}'s ${model.label}, so prompts and attached files go to ${model.providerLabel}.`;
}

export function EmptyState({
  workspaceRoot,
  model,
  onPick,
  onAddKey,
  now,
  className,
}: EmptyStateProps) {
  const blocked = model !== null && !isSubmittable(model);
  const name = rootName(workspaceRoot);

  return (
    <div
      className={cn(
        "flex min-h-0 flex-1 flex-col items-center justify-center gap-4 px-6 py-8",
        className,
      )}
      data-zoc-empty-state=""
    >
      <div className="flex w-full max-w-[var(--zoc-measure)] flex-col items-center gap-3">
        <ZocMark size={40} state="idle" title="Zoc AI" />

        <h2
          data-zoc-empty-greeting=""
          className="text-center"
          style={{
            color: "var(--zoc-text)",
            fontFamily: "var(--zoc-font-display)",
            fontSize: "var(--zoc-text-display)",
            lineHeight: "var(--zoc-leading-display)",
            fontWeight: 400,
          }}
        >
          {`${greetingFor(now ?? new Date())}.`}
        </h2>

        <p
          data-zoc-empty-prompt=""
          className="max-w-[60ch] text-balance text-center"
          style={{
            color: "var(--zoc-text-secondary)",
            fontSize: "var(--zoc-text-body)",
            lineHeight: "var(--zoc-leading-body)",
          }}
        >
          {blocked ? gateReasonOf(model) : subtitleFor(model, name)}
        </p>
      </div>

      {blocked ? (
        onAddKey === undefined ? null : (
          <button
            type="button"
            data-zoc-empty-add-key=""
            onClick={() => {
              onAddKey(model.provider);
            }}
            className="inline-flex items-center gap-1.5 rounded-[var(--zoc-radius-chip)] border px-2.5 py-1.5 hover:bg-[var(--zoc-row-bg)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[color:var(--zoc-agent-strong)]"
            style={{
              borderColor: "var(--zoc-agent-strong)",
              color: "var(--zoc-text)",
              fontSize: "var(--zoc-text-label)",
            }}
          >
            <KeyRound aria-hidden className="size-3.5" />
            {`Add a ${model.providerLabel} key`}
          </button>
        )
      ) : (
        <ul
          role="list"
          data-zoc-empty-suggestions=""
          className="flex w-full max-w-[var(--zoc-measure)] flex-col gap-1.5"
        >
          {suggestionsFor(workspaceRoot).map((suggestion) => (
            <li key={suggestion.id}>
              <button
                type="button"
                data-zoc-empty-suggestion={suggestion.id}
                onClick={() => {
                  onPick(suggestion.prompt);
                }}
                className="group flex w-full items-center gap-3 rounded-[var(--zoc-radius-card)] border px-3 py-2.5 text-left transition-colors hover:border-[color:var(--zoc-agent-strong)] hover:bg-[var(--zoc-row-bg)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[color:var(--zoc-agent-strong)]"
                style={{
                  backgroundColor: "var(--zoc-elev-1)",
                  borderColor: "var(--zoc-border)",
                }}
              >
                <span className="flex min-w-0 flex-col gap-0.5">
                  <span
                    className="truncate"
                    style={{ color: "var(--zoc-text)", fontSize: "var(--zoc-text-body)" }}
                  >
                    {suggestion.label}
                  </span>
                  <span
                    data-zoc-empty-suggestion-detail={suggestion.id}
                    style={{
                      color: "var(--zoc-text-muted)",
                      fontSize: "var(--zoc-text-meta)",
                      lineHeight: "var(--zoc-leading-meta)",
                    }}
                  >
                    {suggestion.detail}
                  </span>
                </span>
                <ArrowUpRight
                  aria-hidden
                  className="ml-auto size-3.5 shrink-0 opacity-0 transition-opacity group-hover:opacity-100"
                  style={{ color: "var(--zoc-agent-soft)" }}
                />
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
