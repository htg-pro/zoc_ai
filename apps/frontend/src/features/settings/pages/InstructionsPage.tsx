/**
 * Settings → Instructions — 05-settings-pages.md §5.17, frame `png/32-settings-instructions.png`.
 *
 * ## The file list is a real discovery pass
 *
 * `GET /v1/sessions/:id/rules` walks the workspace for `.zoc/rules`, `.cursor/rules` and `AGENTS.md`
 * and returns every source with its content — the same read Overview's "Instructions" count comes from.
 * So the rows here are the files this workspace actually loads, `lib/rules-sources.ts` classifies each
 * one, and the token figures are `estimateDocumentTokens` — the conservative, tokenizer-independent
 * estimate the composer's own census uses, labelled as an estimate rather than presented as a count.
 *
 * The read needs a live session, and 404s without one: that is why `overview-loader.ts` reaches for
 * `listSessions()` first, and this page does the same. With no session the card says so instead of
 * claiming the workspace has no instructions.
 *
 * ## ponytail: one read, no cache
 *
 * `overview-loader.ts` has the same note for the same call, and it matters more here because this page
 * shows every document rather than a count: the gateway answers with an `os.walk` plus a read of up to
 * 200 files at 256 KB. One read per mount, no refresh button, and a cache belongs in front of the
 * gateway rather than in this component.
 *
 * ## A broken rule is reported, not counted
 *
 * `displayedRuleError` (`features/chat/rules/rules-editor-model.ts`) is the gateway's read error when
 * there is one, and otherwise the frontmatter check: an unclosed `---` block, a frontmatter line that is
 * not `key: value`, a file that is not UTF-8. Those load and do nothing, so a page that showed them as
 * healthy files was hiding the failure this page exists to surface.
 *
 * ## What has no producer
 *
 * Per-file enable/disable, the loading-behaviour switches and the memory rows: the gateway decides what
 * it loads and takes no flag from the renderer, and there is no memory subsystem in this build. Each row
 * says which of those it is. The module's own enable map is renderer-side and deliberately unused for
 * the same reason — a toggle the loader never reads is a control that does nothing.
 */

import { FileText } from "lucide-react";
import { useEffect, useState } from "react";

import { EmptyState, Pill, Section, SettingRow, SettingsCard, Toggle } from "@/components/ui";
import { estimateDocumentTokens } from "@/features/chat/composer/attachment-model";
import { displayedRuleError } from "@/features/chat/rules/rules-editor-model";
import { classifyRuleSource } from "@/lib/rules-sources";
import { getWorkspaceServicesClient } from "@/lib/workspace-services-client";
import { orNull } from "@/screens/overview-loader";
import { useWorkingPage } from "@/screens/working-page-store";

import { SettingsPage } from "../SettingsPage";

/** §5.17's "Warn when instructions exceed 2k tokens", as the number the warn line uses. */
const WARN_TOKENS = 2000;

interface RuleRow {
  path: string;
  label: string;
  tokens: number | null;
  error: string | null;
}

type Load =
  | { state: "reading" }
  | { state: "no-session" }
  | { state: "unavailable" }
  | { state: "ready"; rows: RuleRow[]; active: boolean };

export function InstructionsPage() {
  const workspaceRoot = useWorkingPage().workspaceRoot;
  const [load, setLoad] = useState<Load>({ state: "reading" });

  useEffect(() => {
    let live = true;
    void (async () => {
      const client = await orNull(getWorkspaceServicesClient);
      if (client === null) {
        if (live) setLoad({ state: "unavailable" });
        return;
      }
      const sessions = await orNull(() => client.listSessions());
      const session = sessions?.find((entry) => entry.status !== "closed");
      if (session === undefined) {
        if (live) setLoad({ state: "no-session" });
        return;
      }
      const rules = await orNull(() => client.getProjectRules(session.id));
      if (!live) return;
      if (rules === null) {
        setLoad({ state: "unavailable" });
        return;
      }
      /* `sources` is the path list and `documents` carries the contents. Joined on path rather than by
       * index: a document that failed to read is reported with an `error` and no content, and pairing
       * by position would attribute that failure to whichever path happened to line up. */
      const byPath = new Map(rules.documents.map((document) => [document.path, document]));
      setLoad({
        state: "ready",
        active: rules.active,
        rows: rules.sources.map((path) => {
          const document = byPath.get(path);
          const content = document?.content ?? null;
          /* `displayedRuleError` is the gateway's own read error *or*, when the file read fine, the
           * frontmatter validation — `features/chat/rules/rules-editor-model.ts`, which had no surface.
           * That second case is the one worth having: a rule whose `---` block never closes is loaded and
           * silently does nothing, and until now this page reported it as a healthy file. */
          const problem = document === undefined ? null : displayedRuleError(document);
          return {
            path,
            label: classifyRuleSource(path).label,
            tokens: content === null ? null : estimateDocumentTokens(content),
            error:
              problem === null
                ? null
                : problem.line > 1 || problem.column > 1
                  ? `${problem.message} (line ${String(problem.line)}, column ${String(problem.column)})`
                  : problem.message,
          };
        }),
      });
    })();
    return () => {
      live = false;
    };
  }, [workspaceRoot]);

  const rows = load.state === "ready" ? load.rows : [];
  const total = rows.reduce((sum, row) => sum + (row.tokens ?? 0), 0);

  return (
    <SettingsPage title="Instructions">
      <Section title="Instruction files">
        <SettingsCard className={rows.length === 0 ? "px-0 py-0" : undefined}>
          {rows.length === 0 ? (
            <EmptyState
              icon={FileText}
              title={EMPTY_TITLE[load.state]}
              hint={EMPTY_HINT[load.state]}
            />
          ) : (
            rows.map((row) => (
              <SettingRow
                key={row.path}
                title={row.path}
                description={
                  row.error !== null
                    ? row.error
                    : `${row.label} · ${row.tokens === null ? "not read" : `≈${String(row.tokens)} tokens`}`
                }
                control={
                  <>
                    <Pill size="sm" tone={row.error === null ? "neutral" : "del"}>
                      {row.label}
                    </Pill>
                    <Toggle
                      checked={row.error === null}
                      disabled
                      title="The gateway discovers and loads these files; there is no per-file switch to write."
                      aria-label={row.path}
                    />
                  </>
                }
              />
            ))
          )}
        </SettingsCard>
        {rows.length === 0 ? null : (
          <p className={`font-mono text-[10.5px] ${total > WARN_TOKENS ? "text-warn" : "text-text-3"}`}>
            {`≈${String(total)} tokens across ${String(rows.length)} file${rows.length === 1 ? "" : "s"}` +
              (total > WARN_TOKENS ? ` — over the ${String(WARN_TOKENS)}-token guideline` : "")}
          </p>
        )}
      </Section>

      <Section title="Loading behaviour">
        <SettingsCard>
          <SettingRow
            title="Load workspace instructions automatically"
            description={
              load.state === "ready" && !load.active
                ? "The gateway reports no active rule set for this session."
                : "Every discovered file is loaded with the session. The gateway decides this and takes no flag from here."
            }
            control={
              <Toggle
                checked={load.state !== "ready" || load.active}
                disabled
                title="Discovery happens gateway-side, before the renderer is involved."
                aria-label="Load workspace instructions automatically"
              />
            }
          />
          <SettingRow
            title="Include directory-scoped files"
            description="A nested AGENTS.md applies to its own subtree, and the nearest file wins. That precedence is the gateway's."
            control={
              <Toggle
                checked
                disabled
                title="Nested discovery is part of the walk; excluding it would need a gateway parameter."
                aria-label="Include directory-scoped files"
              />
            }
          />
          <SettingRow
            title="Warn when instructions exceed 2k tokens"
            description="The line above turns warn past the guideline. It is an estimate, so it warns rather than blocks."
            control={
              <Toggle
                checked
                disabled
                title="Always on: the figure is already drawn, and hiding the warning would not make the prompt smaller."
                aria-label="Warn when instructions exceed 2k tokens"
              />
            }
          />
        </SettingsCard>
      </Section>

      <Section title="Memory">
        <SettingsCard>
          <SettingRow
            title="Memory directory"
            description="No memory subsystem ships in this build — nothing writes or recalls one."
            disabled
            control={<span className="font-mono text-[11px] text-text-3">—</span>}
          />
          <SettingRow
            title="Write memories automatically"
            description="The store exists — Workspace_Services keeps a per-workspace memory with stats, compaction and forget — but the writer is the agent's own judgement during a run, not a switch. There is no global on/off to offer: a run either found something worth recording or it did not."
            control={
              <Pill size="sm" tone="add">
                agent-decided
              </Pill>
            }
          />
        </SettingsCard>
      </Section>
    </SettingsPage>
  );
}

const EMPTY_TITLE: Record<Load["state"], string> = {
  reading: "Reading the workspace…",
  "no-session": "No open session",
  unavailable: "The gateway did not answer",
  ready: "No instruction files found",
};

const EMPTY_HINT: Record<Load["state"], string> = {
  reading: "The discovery pass walks the workspace for AGENTS.md and the two rules directories.",
  "no-session":
    "Instruction discovery is scoped to a session. Start one and this list fills from the workspace.",
  unavailable:
    "Workspace_Services serves the discovery pass. With it down, the file list cannot be reported — this is not a claim that there are none.",
  ready:
    "Add an AGENTS.md at the workspace root, or a file under .zoc/rules, and it is loaded with the next session.",
};
