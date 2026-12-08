/**
 * Settings → Hooks — 05-settings-pages.md §5.18, and the page that replaces this build's
 * "No hook runner" empty state (P2 item 17).
 *
 * ## What is real here and what enforces it
 *
 * Every row writes `lib/hooks-config.ts`, and `zoc-transport.ts` puts the enabled ones on the run
 * request. Agent_Runtime's `permissions/gate.ts` runs them — after both permission gates, so a hook can
 * only refuse a call the policy already allowed, never widen one — and `hooks/runner.ts` bounds them.
 *
 * The three claims this page makes and does not invent:
 *
 * * **Every tool, not just the gated ones.** The gate wraps writes, commands and MCP calls; reads are
 *   never gated (R11.3), so `hookUngatedTools` wraps those instead. Before that existed a hook matching
 *   `workspace_read` was accepted here and silently never fired, which is why the matcher can name any
 *   tool at all.
 * * **Two events, not five.** `PreToolUse` and `PostToolUse` are what the gate produces, because it is
 *   the single point every tool call passes through. `UserPromptSubmit`, `SessionStart` and `Stop` are
 *   call sites in the run driver that do not exist yet, so they are not offered — an event in this
 *   dropdown that nothing emits is the decorative control §5 forbids.
 * * **Blocking is `PreToolUse` only.** The runner ignores `blocking` on a post-hook rather than
 *   honouring it, so the control is hidden there rather than shown and quietly disregarded.
 * * **The timeout is the runner's, not a preference.** `DEFAULT_HOOK_TIMEOUT_MS` applies and
 *   `MAX_HOOK_TIMEOUT_MS` caps it; the row states both instead of pretending to set them.
 *
 * The matcher is a literal tool name or `*`, matching the runner: a user-supplied regex evaluated
 * against every tool call is a foot-gun with no upside.
 */

import { Trash2, Webhook } from "lucide-react";
import { useEffect, useState } from "react";

import {
  Button,
  EmptyState,
  Pill,
  Section,
  Select,
  SettingRow,
  SettingsCard,
  Toggle,
} from "@/components/ui";
import {
  addHook,
  getHooks,
  MAX_COMMAND_LENGTH,
  MAX_HOOKS,
  removeHook,
  setHookEnabled,
  subscribeHooks,
  type HookEvent,
} from "@/lib/hooks-config";

import { SettingsPage } from "../SettingsPage";

/** The runner's own bounds, restated for the Execution rows rather than re-decided here. */
const DEFAULT_TIMEOUT_MS = 10_000;
const MAX_TIMEOUT_MS = 60_000;

interface Draft {
  event: HookEvent;
  matcher: string;
  command: string;
  blocking: boolean;
}

const EMPTY_DRAFT: Draft = { event: "PreToolUse", matcher: "*", command: "", blocking: false };

function useHooks() {
  const [hooks, setHooks] = useState(getHooks);
  useEffect(() => subscribeHooks(() => setHooks(getHooks())), []);
  return hooks;
}

export function HooksPage() {
  const hooks = useHooks();
  const [draft, setDraft] = useState<Draft | null>(null);
  const [filter, setFilter] = useState("");

  const needle = filter.trim().toLowerCase();
  const shown =
    needle === ""
      ? hooks
      : hooks.filter(
          (hook) =>
            hook.command.toLowerCase().includes(needle) ||
            hook.event.toLowerCase().includes(needle) ||
            hook.matcher.toLowerCase().includes(needle),
        );

  return (
    <SettingsPage title="Hooks">
      <div className="flex h-[34px] shrink-0 flex-row items-center gap-3">
        <input
          aria-label="Search hooks by event or command…"
          placeholder="Search hooks by event or command…"
          value={filter}
          onChange={(event) => {
            setFilter(event.target.value);
          }}
          className="h-[30px] w-[300px] rounded-control border border-border-2 bg-bg-3 px-2 font-ui text-[11.5px] text-text-1 placeholder:text-text-3"
        />
        <div className="flex-1" />
        <Button
          size="sm"
          disabled={hooks.length >= MAX_HOOKS}
          title={
            hooks.length >= MAX_HOOKS
              ? `A run carries at most ${String(MAX_HOOKS)} hooks.`
              : undefined
          }
          onClick={() => {
            setDraft({ ...EMPTY_DRAFT });
          }}
        >
          New hook
        </Button>
      </div>

      <Section title="Active hooks">
        <SettingsCard className="px-0 py-0">
          <div className="grid h-[31px] shrink-0 grid-cols-[110px_120px_1fr_70px_30px] items-center gap-3 border-b border-border px-4 font-ui text-[9.5px] font-semibold uppercase tracking-[0.07em] text-text-3">
            <span>Event</span>
            <span>Tool</span>
            <span>Command</span>
            <span>On</span>
            <span className="sr-only">Remove</span>
          </div>
          {shown.length === 0 ? (
            <EmptyState
              icon={Webhook}
              title={hooks.length === 0 ? "No hooks yet" : "No hook matches that search"}
              hint={
                hooks.length === 0
                  ? "A hook runs a command before or after a tool call. A PreToolUse hook can refuse the call by exiting non-zero."
                  : "Clear the search to see the rest."
              }
            />
          ) : (
            shown.map((hook) => (
              <div
                key={hook.id}
                className="grid h-[44px] shrink-0 grid-cols-[110px_120px_1fr_70px_30px] items-center gap-3 border-b border-border px-4 last:border-b-0"
              >
                <span>
                  <Pill size="sm" tone={hook.event === "PreToolUse" ? "warn" : undefined}>
                    {hook.event === "PreToolUse" ? "pre" : "post"}
                  </Pill>
                </span>
                <span className="min-w-0 truncate font-mono text-[10.5px] text-text-3">
                  {hook.matcher.trim() === "" ? "*" : hook.matcher}
                </span>
                <span className="min-w-0 truncate font-mono text-[11.5px] text-text-1">
                  {hook.command}
                  {hook.blocking && hook.event === "PreToolUse" ? (
                    <span className="ml-2 font-ui text-[10.5px] text-warn">blocks</span>
                  ) : null}
                </span>
                <Toggle
                  checked={hook.enabled}
                  aria-label={`Enable ${hook.command}`}
                  onCheckedChange={(next) => {
                    setHookEnabled(hook.id, next);
                  }}
                />
                <Button
                  size="sm"
                  variant="ghost"
                  icon={Trash2}
                  aria-label={`Remove ${hook.command}`}
                  onClick={() => {
                    removeHook(hook.id);
                  }}
                />
              </div>
            ))
          )}
        </SettingsCard>

        {draft === null ? null : (
          <form
            className="flex flex-col gap-2 rounded-card border border-border-2 bg-bg-3 px-4 py-3"
            onSubmit={(event) => {
              event.preventDefault();
              if (draft.command.trim().length === 0) return;
              addHook({
                event: draft.event,
                matcher: draft.matcher,
                command: draft.command.trim(),
                args: [],
                // A post-hook cannot block whatever the form said, matching the runner.
                blocking: draft.event === "PreToolUse" && draft.blocking,
                enabled: true,
              });
              setDraft(null);
            }}
          >
            <div className="flex flex-row items-center gap-2">
              <Select
                label="Event"
                size="sm"
                className="w-[140px]"
                value={draft.event}
                onValueChange={(next) => {
                  setDraft({ ...draft, event: next as HookEvent });
                }}
                options={[
                  { value: "PreToolUse", label: "PreToolUse", hint: "before the call" },
                  { value: "PostToolUse", label: "PostToolUse", hint: "after it completes" },
                ]}
              />
              <input
                aria-label="Tool name"
                placeholder="* or a tool name"
                value={draft.matcher}
                onChange={(event) => {
                  setDraft({ ...draft, matcher: event.target.value });
                }}
                className="h-[30px] w-[160px] rounded-control border border-border-2 bg-bg-3 px-2 font-mono text-[11.5px] text-text-1 placeholder:text-text-3"
              />
              <input
                autoFocus
                aria-label="Command"
                placeholder="prettier"
                maxLength={MAX_COMMAND_LENGTH}
                value={draft.command}
                onChange={(event) => {
                  setDraft({ ...draft, command: event.target.value });
                }}
                className="h-[30px] min-w-0 flex-1 rounded-control border border-border-2 bg-bg-3 px-2 font-mono text-[11.5px] text-text-1 placeholder:text-text-3"
              />
            </div>
            {draft.matcher.trim() === "" || draft.matcher.trim() === "*" ? (
              <p className="font-ui text-[10.5px] text-text-3">
                <span className="font-mono">*</span> fires for every tool call, including each file
                read — a slow hook here slows the whole run. Name one tool to narrow it.
              </p>
            ) : null}
            {draft.event === "PreToolUse" ? (
              <label className="flex flex-row items-center gap-2 font-ui text-[11.5px] text-text-2">
                <Toggle
                  checked={draft.blocking}
                  aria-label="Refuse the tool call on a non-zero exit"
                  onCheckedChange={(next) => {
                    setDraft({ ...draft, blocking: next });
                  }}
                />
                Refuse the tool call when this exits non-zero
              </label>
            ) : (
              <p className="font-ui text-[10.5px] text-text-3">
                A PostToolUse hook cannot refuse anything — the call has already run.
              </p>
            )}
            <div className="flex flex-row items-center gap-2">
              <Button size="sm" type="submit" disabled={draft.command.trim().length === 0}>
                Add hook
              </Button>
              <Button
                size="sm"
                variant="ghost"
                type="button"
                onClick={() => {
                  setDraft(null);
                }}
              >
                Cancel
              </Button>
            </div>
          </form>
        )}
      </Section>

      <Section title="Execution">
        <SettingsCard>
          <SettingRow
            title="Hook timeout"
            description={`A hook holds a tool call for at most ${String(DEFAULT_TIMEOUT_MS / 1000)} s, and never longer than ${String(MAX_TIMEOUT_MS / 1000)} s — Agent_Runtime bounds this itself.`}
            control={
              <span className="font-mono text-[11px] text-text-3">
                {String(DEFAULT_TIMEOUT_MS / 1000)} s
              </span>
            }
          />
          <SettingRow
            title="Where hooks run"
            description="Through the same jailed, audited command path the agent uses, so a hook is confined to the run's own root — and an isolated run's hooks fire inside its worktree."
            control={
              <Pill size="sm" tone="add">
                workspace
              </Pill>
            }
          />
          <SettingRow
            title="A hook that cannot run"
            description="A missing binary is the hook's problem, not the agent's: the call proceeds and the failure is logged. The one exception is a blocking PreToolUse hook, which refuses the call it was configured to police."
            control={
              <Pill size="sm" tone="add">
                non-fatal
              </Pill>
            }
          />
        </SettingsCard>
      </Section>

      <Section title="Order of decisions">
        <SettingsCard>
          <SettingRow
            title="Permissions decide first"
            description="A hook only sees calls Settings → Permissions already allowed, so a hook can narrow what the agent may do and never widen it."
            control={
              <Pill size="sm" tone="add">
                live
              </Pill>
            }
          />
        </SettingsCard>
      </Section>
    </SettingsPage>
  );
}
