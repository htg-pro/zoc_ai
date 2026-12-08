/**
 * Settings → Model Defaults — 05-settings-pages.md §5.4, frame `png/19-settings-model-defaults.png`.
 *
 * ## The provider hub is real, and the masked key is deliberately not shown
 *
 * `lib/providers.ts` owns the provider list and `lib/secure-store.ts` owns the keys — in the OS keychain
 * via `secret_set`, which is exactly what §5.4 asks for ("stored in the OS keychain via `keyring`, never
 * in settings.json"). The export draws "sk-ant-•••• 7f2a"; this draws **key saved** and the backend that
 * holds it, because the renderer has no way to read a key back and that is the point: `secureStore` has
 * `has`, `set` and `clear`, and no `get`. A masked tail would require the value to cross a boundary it
 * is not allowed to cross.
 *
 * ## The row Toggle is the key, because the key is what selectability means
 *
 * `features/chat/header/model-catalogue.ts` gates a model on `!requiresKey || hasKey` and nothing else.
 * So "enabled" is not a second field to store — it *is* key presence, and turning a provider off clears
 * its key. That keeps one source of truth for "can this provider be chosen", which is the same rule
 * §5.4's own "a disabled provider must never be selectable as default or fallback" describes.
 *
 * ## Local first
 *
 * The first row is the bundled `llama-server` and reports what it is actually running — the resident
 * model, its quantisation stamp where the filename carries one, and the launch parameters. Sampling and
 * Context & memory edit that same `LocalModel` record, which is §5.14's "one value, three surfaces".
 *
 * ## What the routing block cannot do
 *
 * Fallback, routing strategy, escalation and the spend ceiling all describe a request router that does
 * not exist: a run goes to the provider and model the Working Page names. Those rows say so rather than
 * storing a policy nothing would consult — and §5.4's own warning about silent fallback is the reason
 * that matters here: a "Fallback: claude-sonnet-5" that nothing reads is precisely a silent
 * non-fallback.
 */

import { KeyRound, Plus, Trash2 } from "lucide-react";
import { useEffect, useRef, useState } from "react";

import {
  Button,
  Pill,
  Section,
  SettingRow,
  SettingsCard,
  Slider,
  Toggle,
  TwoCol,
} from "@/components/ui";
import { MISSING } from "@/lib/format-elapsed";
import { DEFAULT_N_GPU_LAYERS } from "@/lib/local-models";
import {
  loadProviders,
  makeProviderId,
  parseModelList,
  providerKeyName,
  providerKeyStates,
  removeProvider,
  subscribeProviderKeys,
  subscribeProviders,
  upsertProvider,
  type ProviderConfig,
} from "@/lib/providers";
import { secureStore, type SecretBackend } from "@/lib/secure-store";
import { llamacppStatus, networkCheck, offlineStatus, type LlamaCppStatus } from "@/lib/tauri-bridge";
import { endpointProviderKeyName } from "@zoc-studio/shared-types/provider-endpoints";

import { LocalModels } from "../LocalModels";
import { patchResidentModel, useResidentModel } from "../local-model-edit";
import {
  finishPendingProvider,
  providerUrl,
  recoverPendingProvider,
  stagePendingProvider,
} from "../pending-provider";
import { SettingsPage } from "../SettingsPage";

const BACKEND_LABEL: Record<SecretBackend, string> = {
  keychain: "the OS keychain",
  vault: "the encrypted vault",
  degraded: "session memory",
};

interface Draft {
  /** Empty for a new provider; the existing id when editing one. */
  id: string;
  newId?: string;
  pending?: boolean;
  name: string;
  baseUrl: string;
  models: string;
  key: string;
}

function restoreDraft(): { draft: Draft | null; failed: boolean } {
  try {
    const saved = recoverPendingProvider();
    return {
      draft: saved ? { ...saved, id: "", newId: saved.id, pending: true, key: "" } : null,
      failed: false,
    };
  } catch {
    return { draft: null, failed: true };
  }
}

export function ModelDefaultsPage() {
  const providers = useProviders();
  const keys = useProviderKeys(providers);
  const model = useResidentModel();
  const [engine, setEngine] = useState<LlamaCppStatus | null>(null);
  const [offline, setOffline] = useState(false);
  const [backend, setBackend] = useState<SecretBackend | null>(null);
  const [restored] = useState(restoreDraft);
  const [draft, setDraft] = useState<Draft | null>(restored.draft);
  const [reach, setReach] = useState<{ id: string; url: string; ok: boolean } | null>(null);
  const actionInFlight = useRef(false);
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState<{ role: "alert" | "status"; text: string } | null>(
    restored.failed
      ? { role: "alert", text: "Could not reopen the saved provider draft." }
      : restored.draft
        ? { role: "status", text: "Finish saving the pending provider or discard its draft." }
        : null,
  );

  useEffect(() => {
    let live = true;
    void llamacppStatus().then((next) => {
      if (live) setEngine(next);
    });
    void offlineStatus().then((next) => {
      if (live) setOffline(next.enabled);
    });
    void secureStore.status().then((status) => {
      if (live) setBackend(status.backend);
    });
    return () => {
      live = false;
    };
  }, []);

  async function runProviderAction(work: () => Promise<void>, failure: string) {
    if (actionInFlight.current) return;
    actionInFlight.current = true;
    setBusy(true);
    setFeedback(null);
    try {
      await work();
    } catch {
      setFeedback({ role: "alert", text: failure });
    } finally {
      actionInFlight.current = false;
      setBusy(false);
    }
  }

  function editProvider(provider: ProviderConfig) {
    setFeedback(null);
    setReach(null);
    setDraft({
      id: provider.id,
      name: provider.name,
      baseUrl: provider.baseUrl,
      models: provider.models.map((entry) => entry.id).join(", "),
      key: "",
    });
  }

  function clearProviderKey(id: string) {
    void runProviderAction(async () => {
      await clearSavedKey(id, providers.find((provider) => provider.id === id)?.baseUrl);
      setFeedback({ role: "status", text: "Provider key cleared." });
    }, "Could not confirm key removal. Open Manage and choose Clear key to retry.");
  }

  function saveProvider(form: Draft) {
    const baseUrl = providerUrl(form.baseUrl);
    if (baseUrl === null) return;
    void runProviderAction(async () => {
      const id = form.id || form.newId || makeProviderId(form.name);
      const name = form.name.trim();
      const keyName = await endpointProviderKeyName(id, baseUrl);
      const key = form.key.trim();
      const pending = !form.id && (key.length > 0 || form.pending === true);
      const nextDraft = form.id ? form : { ...form, newId: id, pending };
      if (pending) stagePendingProvider({ id, name, baseUrl, models: form.models });
      setDraft(nextDraft);

      let temporary = false;
      if (key) {
        const result = await secureStore.set(keyName, key);
        setBackend(result.backend);
        temporary = !result.durable;
        setDraft({ ...nextDraft, key: "" });
      } else if (pending && !(await secureStore.has(keyName))) {
        setFeedback({ role: "alert", text: "Enter the API key for this endpoint to finish saving." });
        return;
      }

      try {
        const previous = providers.find((provider) => provider.id === id);
        upsertProvider({
          id,
          name,
          baseUrl,
          requiresKey: previous?.requiresKey ?? true,
          builtin: previous?.builtin ?? false,
          models: parseModelList(form.models).map(
            (model) => previous?.models.find((saved) => saved.id === model.id) ?? model,
          ),
          modelsFetchedAt: previous?.modelsFetchedAt,
        });
      } catch {
        setFeedback({ role: "alert", text: "Could not save provider settings. Retry the save." });
        return;
      }
      if (pending) {
        try {
          finishPendingProvider(id);
        } catch {
          // A committed provider makes its recovery record inert.
        }
      }
      if (temporary) {
        setFeedback({ role: "status", text: "This key is available only until the app exits." });
      }
      setDraft(null);
    }, "Could not save the provider. Check settings and key storage, then retry.");
  }

  function discardDraft(form: Draft) {
    if (!form.pending || !form.newId) {
      setDraft(null);
      return;
    }
    const id = form.newId;
    void runProviderAction(async () => {
      const pending = recoverPendingProvider();
      if (pending?.id === id) {
        await clearSavedKey(id, pending.baseUrl);
        finishPendingProvider(id);
      }
      setDraft(null);
    }, "Could not discard the provider draft. Check key storage and retry.");
  }

  return (
    <SettingsPage title="Model Defaults">
      <div className="flex h-[34px] shrink-0 flex-row items-center gap-3">
        <span className="font-ui text-[11.5px] text-text-2">Default provider</span>
        <span className="font-mono text-[11px] text-text-1">Local · llama.cpp</span>
        <div className="flex-1" />
        {/* §5.4: "the hint is live — it applies when Privacy → Offline mode is on". */}
        <span className={`font-ui text-[10.5px] ${offline ? "text-warn" : "text-text-3"}`}>
          {offline
            ? "Offline mode is on — every cloud provider is blocked, key or no key"
            : "Cloud providers stay disabled while Offline mode is on"}
        </span>
        <Button
          size="sm"
          icon={Plus}
          disabled={busy || draft !== null}
          onClick={() => {
            setFeedback(null);
            setReach(null);
            setDraft({ id: "", name: "", baseUrl: "", models: "", key: "" });
          }}
        >
          Add provider
        </Button>
      </div>

      {/* Before Providers, because §5.4's "Local first" is a claim about order as much as about defaults:
          the local engine is the one that needs no key, and registering weights for it is the first thing a
          machine with none has to do. `LocalModels` owns the picker and the list; the Providers row below
          reports the same record read-only. */}
      <LocalModels />

      <Section title="Providers">
        <SettingsCard>
          <SettingRow
            title="Local · llama.cpp"
            description={localLine(engine, model)}
            control={
              <>
                <Pill size="sm" tone="accent">
                  Default
                </Pill>
                <span className="font-mono text-[10.5px] text-text-3">no key required</span>
                <Toggle
                  checked
                  disabled
                  title="The bundled engine is always available; it is what makes this app local-first."
                  aria-label="Local · llama.cpp"
                />
              </>
            }
          />
          {providers.map((provider) => (
            <SettingRow
              key={provider.id}
              title={provider.name}
              description={`${provider.baseUrl} · ${provider.models.map((entry) => entry.id).join(" · ") || "no models listed"}`}
              status={
                reach?.id === provider.id &&
                reach.url === providerUrl(provider.baseUrl) &&
                draft?.id !== provider.id ? (
                  <ReachabilityStatus ok={reach.ok} />
                ) : null
              }
              control={(ids) => (
                <>
                  <Pill size="sm" tone={keys.get(provider.id) === true ? "add" : "warn"}>
                    {keys.get(provider.id) === true ? "Key available" : "Key needed"}
                  </Pill>
                  <Button
                    size="sm"
                    variant="secondary"
                    disabled={busy || draft !== null}
                    onClick={() => editProvider(provider)}
                  >
                    Manage
                  </Button>
                  <Toggle
                    checked={keys.get(provider.id) === true}
                    disabled={offline || busy || draft !== null}
                    title={
                      offline
                        ? "Offline mode blocks every cloud provider."
                        : "A provider is selectable exactly when a key is stored for it, so turning this off clears the key."
                    }
                    onCheckedChange={(next) => {
                      if (next) {
                        editProvider(provider);
                        return;
                      }
                      clearProviderKey(provider.id);
                    }}
                    aria-labelledby={ids.titleId}
                  />
                </>
              )}
            />
          ))}
        </SettingsCard>
      </Section>

      {feedback === null ? null : (
        <p
          role={feedback.role}
          className={`font-ui text-[11.5px] ${feedback.role === "alert" ? "text-warn" : "text-text-2"}`}
        >
          {feedback.text}
        </p>
      )}

      {draft === null ? null : (
        <ProviderDrawer
          draft={draft}
          backend={backend}
          busy={busy}
          offline={offline}
          reachable={
            reach?.id === draft.id && reach.url === providerUrl(draft.baseUrl) ? reach.ok : null
          }
          removable={providers.some((provider) => provider.id === draft.id && !provider.builtin)}
          onChange={setDraft}
          onClose={() => discardDraft(draft)}
          onSave={() => saveProvider(draft)}
          onClearKey={() => clearProviderKey(draft.id)}
          onRemove={() => {
            void runProviderAction(async () => {
              await clearSavedKey(draft.id, providers.find((provider) => provider.id === draft.id)?.baseUrl);
              try {
                removeProvider(draft.id);
              } catch {
                setFeedback({
                  role: "alert",
                  text: "The key was cleared. Could not remove the provider settings. Retry Remove.",
                });
                return;
              }
              setDraft(null);
            }, "Could not confirm key removal. The provider is still configured.");
          }}
          onTest={(url, id) => {
            void runProviderAction(async () => {
              setReach(null);
              setReach({ id, url, ok: await networkCheck(url, true) });
            }, "Could not check the provider's network policy.");
          }}
        />
      )}

      <TwoCol>
        <Section title="Defaults & routing">
          <SettingsCard>
            <SettingRow
              title="Model"
              description="Loaded when a session starts without an explicit model."
              control={
                <span className="font-mono text-[11px] text-text-1">
                  {model === null ? MISSING : `Local · ${model.name}`}
                </span>
              }
            />
            <SettingRow
              title="Fallback"
              description="No request router exists: a run goes to the provider the Working Page names, and a failure is reported rather than re-routed."
              disabled
              control={<span className="font-mono text-[11px] text-text-3">{MISSING}</span>}
            />
            <SettingRow
              title="Load on launch"
              description="Nothing calls llamacpp_load at boot; the first run warms the engine."
              disabled
              control={
                <Toggle
                  checked={false}
                  disabled
                  title="Needs a boot-time load, which would also mean holding VRAM before anyone asked for it."
                  aria-label="Load on launch"
                />
              }
            />
            <SettingRow
              title="Routing strategy"
              description="One provider per run, chosen explicitly. There is nothing to escalate between."
              disabled
              control={<span className="font-mono text-[11px] text-text-3">local only</span>}
            />
            <SettingRow
              title="Spend ceiling per session"
              description="No cost accounting crosses the runtime boundary, so a ceiling could not be enforced."
              disabled
              control={<span className="font-mono text-[11px] text-text-3">{MISSING}</span>}
            />
          </SettingsCard>
        </Section>

        <div className="flex flex-col gap-5">
          <Section title="Sampling">
            <SettingsCard>
              <SettingRow
                title="Temperature"
                description="Lower is steadier for code edits."
                disabled={model === null}
                control={
                  <span className="font-mono text-[11px] text-text-1">
                    {model === null ? MISSING : (model.temperature ?? 0.2).toFixed(2)}
                  </span>
                }
              >
                {model === null ? null : (
                  <Slider
                    aria-label="Temperature"
                    min={0}
                    max={100}
                    value={Math.round((model.temperature ?? 0.2) * 100)}
                    onChange={(next) => {
                      patchResidentModel({ temperature: next / 100 });
                    }}
                  />
                )}
              </SettingRow>
              <SettingRow
                title="Top-P"
                description="Nucleus cutoff applied after temperature."
                disabled={model === null}
                control={
                  <span className="font-mono text-[11px] text-text-1">
                    {model === null ? MISSING : (model.top_p ?? 0.95).toFixed(2)}
                  </span>
                }
              >
                {model === null ? null : (
                  <Slider
                    aria-label="Top-P"
                    min={0}
                    max={100}
                    value={Math.round((model.top_p ?? 0.95) * 100)}
                    onChange={(next) => {
                      patchResidentModel({ top_p: next / 100 });
                    }}
                  />
                )}
              </SettingRow>
            </SettingsCard>
          </Section>

          <Section title="Context & memory">
            <SettingsCard>
              <SettingRow
                title="Context length"
                description="Longer contexts cost VRAM even when unused. Shared with Settings → Advanced."
                control={
                  <span className="font-mono text-[11px] text-text-1">
                    {model?.n_ctx === undefined ? MISSING : `${model.n_ctx.toLocaleString()} tokens`}
                  </span>
                }
              />
              <SettingRow
                title="GPU offload"
                description="Layers handed to the GPU; the rest run on CPU."
                control={
                  <span className="font-mono text-[11px] text-text-1">
                    {model === null
                      ? MISSING
                      : `${String(model.n_gpu_layers ?? DEFAULT_N_GPU_LAYERS)} layers`}
                  </span>
                }
              />
              <SettingRow
                title="Keep model in VRAM"
                description="The engine stays resident while the app runs; there is no eviction policy to set."
                disabled
                control={
                  <Toggle
                    checked
                    disabled
                    title="llamacpp_unload is the only way out, and the Runtime page reports residency."
                    aria-label="Keep model in VRAM"
                  />
                }
              />
            </SettingsCard>
          </Section>
        </div>
      </TwoCol>
    </SettingsPage>
  );
}

/**
 * §5.4's provider drawer, inline rather than a second overlay.
 *
 * The popup is already a modal with a focus trap; a drawer over it would trap focus inside the first
 * trap. The key field is write-only in both directions — typed in, handed to `secureStore.set`, and
 * never read back. New credentials follow the current storage backend.
 */
function ProviderDrawer({
  draft,
  backend,
  busy,
  offline,
  reachable,
  removable,
  onChange,
  onClose,
  onSave,
  onClearKey,
  onRemove,
  onTest,
}: {
  draft: Draft;
  backend: SecretBackend | null;
  busy: boolean;
  offline: boolean;
  reachable: boolean | null;
  removable: boolean;
  onChange: (draft: Draft) => void;
  onClose: () => void;
  onSave: () => void;
  onClearKey: () => void;
  onRemove: () => void;
  onTest: (baseUrl: string, id: string) => void;
}) {
  const editing = draft.id !== "";
  const baseUrl = providerUrl(draft.baseUrl);
  const valid = draft.name.trim().length > 0 && baseUrl !== null;

  return (
    <Section title={editing ? `Manage ${draft.name}` : "Add provider"}>
      <form
        className="flex flex-col gap-3 rounded-card border border-border-2 bg-bg-2 px-4 py-4"
        onSubmit={(event) => {
          event.preventDefault();
          if (valid && !busy) onSave();
        }}
      >
        <Field
          label="Name"
          disabled={busy}
          value={draft.name}
          placeholder="Anthropic"
          onChange={(value) => {
            onChange({ ...draft, name: value });
          }}
        />
        <Field
          label="Base URL"
          disabled={busy || draft.pending === true}
          value={draft.baseUrl}
          placeholder="https://api.anthropic.com/v1"
          onChange={(value) => {
            onChange({ ...draft, baseUrl: value });
          }}
        />
        {draft.baseUrl.trim() && baseUrl === null ? (
          <p role="status" className="font-ui text-[10.5px] text-warn">
            Enter an HTTPS base URL without credentials, a query, or a fragment. HTTP is supported for loopback endpoints.
          </p>
        ) : null}
        {draft.pending ? (
          <p className="font-ui text-[10.5px] text-text-3">
            The pending key is tied to this URL. Cancel the draft to choose a different endpoint.
          </p>
        ) : null}
        <p className="font-ui text-[10.5px] text-text-3">
          Cloud runs send your prompt and context to this URL. Save an API key for each endpoint you use.
        </p>
        <Field
          label="Models"
          disabled={busy}
          value={draft.models}
          placeholder="claude-opus-5, claude-sonnet-5"
          onChange={(value) => {
            onChange({ ...draft, models: value });
          }}
        />
        <Field
          label="API key"
          disabled={busy}
          value={draft.key}
          placeholder={editing ? "Paste a new key to replace the stored one" : "sk-…"}
          password
          onChange={(value) => {
            onChange({ ...draft, key: value });
          }}
        />
        <p className="flex flex-row items-center gap-1.5 font-ui text-[10.5px] text-text-3">
          <KeyRound size={12} strokeWidth={1.9} aria-hidden />
          {backend === null
            ? "Checking key storage."
            : `Current key storage uses ${BACKEND_LABEL[backend]}.`}
        </p>
        {reachable === null ? null : <ReachabilityStatus ok={reachable} />}

        <div className="flex flex-row flex-wrap items-center gap-2">
          <Button size="sm" type="submit" disabled={!valid || busy}>
            {editing ? "Save provider" : "Add provider"}
          </Button>
          <Button
            size="sm"
            variant="secondary"
            type="button"
            disabled={busy || offline || baseUrl === null}
            title={offline ? "Offline mode blocks this check." : undefined}
            onClick={() => {
              if (baseUrl !== null) onTest(baseUrl, draft.id);
            }}
          >
            Check network access
          </Button>
          {editing ? (
            <Button
              size="sm"
              variant="secondary"
              type="button"
              disabled={busy}
              onClick={onClearKey}
            >
              Clear key
            </Button>
          ) : null}
          {removable ? (
            <Button
              size="sm"
              variant="danger"
              type="button"
              icon={Trash2}
              disabled={busy}
              onClick={onRemove}
            >
              Remove
            </Button>
          ) : null}
          <Button size="sm" variant="ghost" type="button" disabled={busy} onClick={onClose}>
            Cancel
          </Button>
        </div>
      </form>
    </Section>
  );
}

async function clearSavedKey(id: string, baseUrl?: string): Promise<void> {
  const endpoint = providerUrl(baseUrl ?? "");
  const key = endpoint === null ? providerKeyName(id) : await endpointProviderKeyName(id, endpoint);
  await secureStore.clear(key);
}

function ReachabilityStatus({ ok }: { ok: boolean }) {
  return (
    <p role="status" className={`font-mono text-[10.5px] ${ok ? "text-add" : "text-warn"}`}>
      {ok ? "Network policy allows this URL." : "Network policy could not authorize this URL."}
    </p>
  );
}

function Field({
  label,
  value,
  disabled,
  placeholder,
  password = false,
  onChange,
}: {
  label: string;
  value: string;
  disabled: boolean;
  placeholder: string;
  password?: boolean;
  onChange: (value: string) => void;
}) {
  return (
    <label className="flex flex-row items-center gap-3">
      <span className="w-[80px] shrink-0 font-ui text-[11.5px] text-text-2">{label}</span>
      <input
        type={password ? "password" : "text"}
        value={value}
        disabled={disabled}
        placeholder={placeholder}
        autoComplete={password ? "off" : undefined}
        onChange={(event) => {
          onChange(event.target.value);
        }}
        className="h-[30px] min-w-0 flex-1 rounded-control border border-border-2 bg-bg-3 px-2 font-mono text-[11.5px] text-text-1 outline-none placeholder:text-text-3 focus-visible:border-accent"
      />
    </label>
  );
}

/** The local row's second line: what the engine is running, and what it was asked to run. */
function localLine(engine: LlamaCppStatus | null, model: { name: string; path: string } | null): string {
  const parts: string[] = [];
  if (model !== null) parts.push(model.name);
  const quant = /[-.](Q\d[_A-Z0-9]*)\./u.exec(model?.path ?? "")?.[1];
  if (quant !== undefined) parts.push(quant);
  if (engine?.loaded_model_id != null) parts.push("resident");
  else parts.push("not loaded");
  return parts.length === 0 ? "No local model is configured yet." : `${parts.join(" · ")} on this machine`;
}

function useProviders(): ProviderConfig[] {
  const [providers, setProviders] = useState(loadProviders);
  useEffect(() => subscribeProviders(() => setProviders(loadProviders())), []);
  return providers;
}

/** Key presence for every provider, re-read when any key is written or cleared. */
function useProviderKeys(providers: readonly ProviderConfig[]): ReadonlyMap<string, boolean> {
  const [snapshot, setSnapshot] = useState<{
    providers: readonly ProviderConfig[];
    keys: Map<string, boolean>;
  } | null>(null);
  useEffect(() => {
    let revision = 0;
    const read = () => {
      const current = ++revision;
      void providerKeyStates(providers).then(
        (next) => {
          if (revision === current) setSnapshot({ providers, keys: next });
        },
        () => {
          if (revision === current) setSnapshot(null);
        },
      );
    };
    read();
    const stop = subscribeProviderKeys(read);
    return () => {
      revision++;
      stop();
    };
  }, [providers]);
  return snapshot?.providers === providers ? snapshot.keys : new Map();
}
