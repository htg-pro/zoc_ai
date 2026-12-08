/**
 * Settings → Advanced — 05-settings-pages.md §5.14, frame `png/29-settings-advanced.png`.
 *
 * ## "One value, three surfaces, no drift"
 *
 * §5.14 says the Model runtime section "share[s] the same store slice as onboarding step 5 and Model
 * Defaults → Context & memory". It does, literally: every row here edits the resident `LocalModel`
 * through `features/settings/local-model-edit.ts`, which is the record `llama_server.rs` builds the
 * engine's argv from. Change the thread count here and the next load passes `--threads` with it.
 *
 * Two of the export's rows have no field to write — `mmap` and "keep model in memory between sessions"
 * are not `LocalModel` fields and not `llama-server` flags this supervisor passes — and onboarding §3.5
 * already draws those two disabled for the same reason. The third, "Max parallel tool calls", belongs to
 * Agent_Runtime's tool loop, which takes no such setting.
 *
 * ## Profiles
 *
 * `lib/profiles.ts` — the four built-in bundles, and the import/export of a portable settings document —
 * had no surface at all. It belongs here rather than on Appearance: a profile carries agent mode,
 * autonomy and editor chrome together, and the export carries every user-scope key plus the keybinding
 * overrides. The file goes to the workspace folder through the same `fsWriteText` + `fsReveal` pair
 * Activity's CSV export uses, because that is the one writable location this app has agreed on.
 *
 * ## Reset all settings
 *
 * Real, and scoped exactly as §5.14 asks: every key in `SETTINGS_REGISTRY` loses its user-scope
 * override, so the app returns to its defaults, and nothing touches the model weights, the permission
 * config or the extension list. Typed confirmation, because it is not undoable.
 */

import { useState } from "react";

import { Button, Section, Select, SettingRow, SettingsCard, Toggle } from "@/components/ui";
import { MISSING } from "@/lib/format-elapsed";
import {
  DEFAULT_CONTEXT_WINDOW,
  DEFAULT_N_BATCH,
  DEFAULT_N_THREADS,
} from "@/lib/local-models";
import { basename } from "@/lib/paths";
import {
  activeProfileId,
  applyProfile,
  BUILTIN_PROFILES,
  exportProfile,
  importProfile,
} from "@/lib/profiles";
import { resetSetting, SETTINGS_REGISTRY } from "@/lib/settings";
import { fsReadText, fsReveal, fsWriteText, pickWorkspaceFiles } from "@/lib/tauri-bridge";
import { readWorkingPage } from "@/screens/working-page-store";

import { patchResidentModel, useResidentModel } from "../local-model-edit";
import { SettingsPage } from "../SettingsPage";

/** The file a profile export is written as, beside Activity's `zoc-activity.csv`. */
const PROFILE_FILE = "zoc-profile.json";

/** The pick-lists the export draws, as the values `llama-server` accepts. */
const CONTEXT_STEPS = [32_768, 131_072, 262_144];
const BATCH_STEPS = [256, 512, 1024, 2048];
const THREAD_STEPS = [4, 8, 12, 16, 24, 32];

export function AdvancedPage() {
  const model = useResidentModel();
  const [confirming, setConfirming] = useState(false);
  const [typed, setTyped] = useState("");
  const [done, setDone] = useState(false);
  /* Profiles — `lib/profiles.ts`, which had no surface at all. `activeProfileId` reads its own stored
   * key rather than a settings key, so this is local state seeded from it and written through
   * `applyProfile`; re-reading on every render would fight the input. */
  const [profile, setProfile] = useState(() => activeProfileId());
  const [profileNote, setProfileNote] = useState<string | null>(null);
  const [profileError, setProfileError] = useState<string | null>(null);

  const numberRow = (
    title: string,
    description: string,
    value: number,
    steps: number[],
    format: (value: number) => string,
    write: (value: number) => void,
  ) => (
    <SettingRow
      title={title}
      description={description}
      disabled={model === null}
      control={
        model === null ? (
          <span className="font-mono text-[11px] text-text-3">{MISSING}</span>
        ) : (
          /* The design's own `Select`, not a bare `<select>`.
           *
           * The first version of this page used the native element, and the browser draws that with the
           * platform's colours — a white popup with black text on a dark app, and a control whose height the
           * OS decides rather than the 28px row. `components/ui/Select` is the Radix one every other settings
           * page uses: same bg-3 fill, same border-2, same 7px radius, same mono value, and a portalled menu
           * that inherits the token palette. */
          <Select
            label={title}
            value={String(value)}
            onValueChange={(next) => {
              write(Number(next));
            }}
            options={steps.map((step) => ({ value: String(step), label: format(step) }))}
            size="sm"
          />
        )
      }
    />
  );

  return (
    <SettingsPage title="Advanced">
      <Section title="Performance">
        <SettingsCard>
          <SettingRow
            title="Max parallel tool calls"
            description="Agent_Runtime's tool loop decides this per run; it takes no setting."
            disabled
            control={<span className="font-mono text-[11px] text-text-3">{MISSING}</span>}
          />
          {numberRow(
            "Context window",
            "Larger windows need more VRAM for the KV cache.",
            model?.n_ctx ?? DEFAULT_CONTEXT_WINDOW,
            CONTEXT_STEPS,
            (value) => `${String(Math.round(value / 1024))}k tokens`,
            (value) => {
              patchResidentModel({ n_ctx: value });
            },
          )}
          <SettingRow
            title="Aggressive prompt caching"
            description="Prompt reuse is llama-server's own; nothing here configures it."
            disabled
            control={
              <Toggle
                checked={false}
                disabled
                title="No cache policy flag is passed to the engine."
                aria-label="Aggressive prompt caching"
              />
            }
          />
        </SettingsCard>
      </Section>

      <Section title="Model runtime">
        <SettingsCard>
          {numberRow(
            "CPU threads",
            "Passed to llama-server as --threads on the next load.",
            model?.n_threads ?? DEFAULT_N_THREADS,
            THREAD_STEPS,
            (value) => String(value),
            (value) => {
              patchResidentModel({ n_threads: value });
            },
          )}
          {numberRow(
            "Batch size",
            "Prompt-processing batch. Larger uses more VRAM for the same context.",
            model?.n_batch ?? DEFAULT_N_BATCH,
            BATCH_STEPS,
            (value) => String(value),
            (value) => {
              patchResidentModel({ n_batch: value });
            },
          )}
          <SettingRow
            title="mmap model weights"
            description="Loads GGUF lazily instead of reading it all into RAM. Not a flag this supervisor passes."
            disabled
            control={
              <Toggle
                checked
                disabled
                title="llama-server maps by default and takes no --no-mmap from here."
                aria-label="mmap model weights"
              />
            }
          />
          <SettingRow
            title="Flash attention"
            description="Faster attention kernels where the build supports them."
            disabled={model === null}
            control={(ids) => (
              <Toggle
                checked={model?.flash_attn === true}
                disabled={model === null}
                onCheckedChange={(next) => {
                  patchResidentModel({ flash_attn: next });
                }}
                aria-labelledby={ids.titleId}
              />
            )}
          />
          <SettingRow
            title="Keep model in memory between sessions"
            description="The engine stays resident while the app runs; there is no eviction policy to set."
            disabled
            control={
              <Toggle
                checked
                disabled
                title="Residency is the supervisor's own — llamacpp_unload is the only way out, and the Runtime page reports it."
                aria-label="Keep model in memory between sessions"
              />
            }
          />
        </SettingsCard>
      </Section>

      <Section title="Profiles">
        <SettingsCard>
          <SettingRow
            title="Settings profile"
            description="A named bundle of defaults — agent mode, autonomy and editor chrome — written into your user scope. A workspace can still override any single key afterwards."
            status={
              profileNote === null ? null : (
                <p role="status" className="font-mono text-[10.5px] text-add">
                  {profileNote}
                </p>
              )
            }
            control={
              <Select
                label="Settings profile"
                value={profile}
                onValueChange={(next) => {
                  const id = next as typeof profile;
                  setProfile(id);
                  applyProfile(id);
                  setProfileError(null);
                  setProfileNote(
                    `${BUILTIN_PROFILES.find((row) => row.id === id)?.name ?? id} applied.`,
                  );
                }}
                options={BUILTIN_PROFILES.map((row) => ({ value: row.id, label: row.name }))}
                size="sm"
              />
            }
          />
          <SettingRow
            title="Export settings"
            description={`Writes ${PROFILE_FILE} to your workspace folder: every user-scope setting plus your keybinding overrides, as portable JSON.`}
            status={
              profileError === null ? null : (
                <p role="alert" className="font-mono text-[10.5px] text-del">
                  {profileError}
                </p>
              )
            }
            control={
              <Button
                size="sm"
                variant="secondary"
                onClick={() => {
                  setProfileNote(null);
                  setProfileError(null);
                  const root = readWorkingPage().workspaceRoot;
                  if (root === null) {
                    setProfileError("Open a workspace first — there is nowhere to write the file yet.");
                    return;
                  }
                  /* The same destination and the same helpers Activity's CSV export uses: a bare slash
                   * join (the root is already platform-shaped), then a best-effort reveal. */
                  const path = `${root.replace(/[/\\]+$/u, "")}/${PROFILE_FILE}`;
                  void fsWriteText(path, exportProfile()).then((written) => {
                    if (!written) {
                      setProfileError(`Could not write ${PROFILE_FILE} to your workspace.`);
                      return;
                    }
                    setProfileNote(`Written to ${path}`);
                    void fsReveal(path).catch(() => undefined);
                  });
                }}
              >
                Export
              </Button>
            }
          />
          <SettingRow
            title="Import settings"
            description="Reads a profile document back into your user scope. Unknown keys and malformed values are dropped rather than applied."
            control={
              <Button
                size="sm"
                variant="secondary"
                onClick={() => {
                  setProfileNote(null);
                  setProfileError(null);
                  void (async () => {
                    const picked = (await pickWorkspaceFiles(readWorkingPage().workspaceRoot))[0];
                    if (picked === undefined) return;
                    const text = await fsReadText(picked);
                    if (text === null) {
                      setProfileError("That file could not be read.");
                      return;
                    }
                    try {
                      importProfile(text);
                      setProfileNote(`Imported ${basename(picked)}.`);
                    } catch {
                      // `parseProfileExport` throws only on malformed JSON; every other bad value is
                      // already dropped by the coercion pass.
                      setProfileError("That file is not a profile document.");
                    }
                  })();
                }}
              >
                Import
              </Button>
            }
          />
        </SettingsCard>
      </Section>

      <Section title="Configuration">
        <SettingsCard>
          <SettingRow
            title="Config file"
            description="Written by Desktop_Core. The workspace scope lives in that folder's own .zoc/settings.json."
            control={
              <span className="font-mono text-[11px] text-text-2">~/.zoc-studio/desktop.json</span>
            }
          />
          <SettingRow
            title="Edit raw config"
            description="The file is written by the app on every change; hand-editing it while ZOC is open would be overwritten."
            disabled
            control={
              <Button size="sm" variant="secondary" disabled title="No raw editor in this build.">
                Open file
              </Button>
            }
          />
          <SettingRow
            title="Reset all settings"
            description="Restores every page on this list to its default. Model downloads, permissions and extensions are untouched."
            status={
              done ? (
                <p role="status" className="font-mono text-[10.5px] text-add">
                  Every setting is back to its default.
                </p>
              ) : null
            }
            control={
              confirming ? null : (
                <Button
                  size="sm"
                  variant="danger"
                  onClick={() => {
                    setConfirming(true);
                    setTyped("");
                    setDone(false);
                  }}
                >
                  Reset
                </Button>
              )
            }
          >
            {confirming ? (
              <form
                className="flex flex-row items-center gap-2 rounded-card border border-del bg-del-soft px-3 py-3"
                onSubmit={(event) => {
                  event.preventDefault();
                  if (typed !== "reset") return;
                  for (const spec of SETTINGS_REGISTRY) resetSetting("user", spec.key);
                  setConfirming(false);
                  setDone(true);
                }}
              >
                <input
                  autoFocus
                  aria-label="Type reset to confirm"
                  value={typed}
                  onChange={(event) => {
                    setTyped(event.target.value);
                  }}
                  placeholder="reset"
                  className="h-[30px] w-[140px] rounded-control border border-border-2 bg-bg-3 px-2 font-mono text-[11.5px] text-text-1 outline-none placeholder:text-text-3 focus-visible:border-del"
                />
                <Button size="sm" variant="danger" type="submit" disabled={typed !== "reset"}>
                  Reset every setting
                </Button>
                <Button
                  size="sm"
                  variant="ghost"
                  type="button"
                  onClick={() => {
                    setConfirming(false);
                  }}
                >
                  Cancel
                </Button>
              </form>
            ) : null}
          </SettingRow>
        </SettingsCard>
      </Section>
    </SettingsPage>
  );
}
