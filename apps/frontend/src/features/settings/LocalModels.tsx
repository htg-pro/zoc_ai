/**
 * Settings → Model Defaults' local-model list — 05-settings-pages.md §5.4 "Local first".
 *
 * ## The gap this closes
 *
 * The page reported the resident model and nothing else: `localLine` drew "not loaded" or "No local model
 * is configured yet", and there was no control anywhere in Settings to *add* one. `pickGgufFile` had been
 * in `tauri-bridge.ts` since the wizard was written, with a doc comment saying "Used by Settings → Models
 * to register a locally-downloaded model" — and the wizard was its only caller. So a user who skipped the
 * model step, moved a `.gguf`, or downloaded weights afterwards had no way in: the shell's banner said
 * "No model is loaded" and every path to fixing it was behind first-run.
 *
 * Three actions, and each is the one thing its row can honestly offer:
 *
 * * **Choose a `.gguf`** — the native picker, then the same registration the wizard performs.
 * * **Load** — `llamacpp_load` with the record's own parameters, which is exactly what the shell's
 *   "Load …" banner does. Present here because Settings is where a user goes when the banner is the
 *   problem they are trying to solve.
 * * **Use by default / Remove** — array order and array membership. "Default" is index 0 because that is
 *   what every other surface reads; see `local-model-add.ts`.
 *
 * The fit chip is advisory and comes from `local_model_hardware_fit`, the same probe the wizard and the
 * picker use. A `tight` verdict still loads — refusing a file the user deliberately chose would be the
 * app overriding a decision it was only asked to measure.
 */

import { CircleStop, FolderOpen, Play, Star, Trash2 } from "lucide-react";
import { useEffect, useRef, useState } from "react";

import { Button, Pill, Section, SettingRow, SettingsCard, WarnStrip } from "@/components/ui";
import { MISSING } from "@/lib/format-elapsed";
import { saveLocalModels, type LocalModel } from "@/lib/local-models";
import { selectedModelAvailability } from "@/lib/model-availability";
import {
  isTauri,
  llamacppStatus,
  llamacppUnload,
  localModelHardwareFit,
  onLlamaCppStatus,
  pickGgufFile,
  type HardwareFit,
  type LlamaCppStatus,
} from "@/lib/tauri-bridge";
import { loadMissingModel } from "@/shell/runtime";

import {
  addLocalModel,
  deriveQuant,
  promoteToDefault,
  removeLocalModel,
  shortPath,
} from "./local-model-add";
import { useLocalModels } from "./local-model-edit";

/** What the fit probe's three verdicts look like on a row. */
const FIT_TONE = { fits: "add", tight: "warn", exceeds: "del" } as const;

export function LocalModels() {
  const models = useLocalModels();
  /** The row with a command in flight, so a double click cannot start two loads. */
  const [busy, setBusy] = useState<string | null>(null);
  const [operation, setOperation] = useState<"load" | "unload" | "choose" | null>(null);
  const generation = useRef(0);
  const engineEvents = useRef(0);
  const [error, setError] = useState<string | null>(null);
  /** Keyed by model id: the last fit reading, taken when a file is picked or loaded. */
  const [fits, setFits] = useState<Record<string, HardwareFit | null>>({});
  /** The supervisor's own report, so "Unload" appears on the row that is actually holding memory. */
  const [engine, setEngine] = useState<LlamaCppStatus | null>(null);

  const resident = models[0] ?? null;

  useEffect(() => {
    let live = true;
    let observedStatus = false;
    const initialGeneration = generation.current;
    let stop: () => void = () => undefined;
    void llamacppStatus()
      .then((status) => {
        if (live && !observedStatus && generation.current === initialGeneration) setEngine(status);
      })
      .catch((cause: unknown) => {
        if (live && !observedStatus && generation.current === initialGeneration)
          setError(
            cause instanceof Error ? cause.message : "The local engine status is unavailable.",
          );
      });
    /* Subscribed rather than polled, and it is what makes the button pair honest: a load or unload from
     * anywhere — this section, the shell's banner, a crash — moves every row at once, because the engine
     * publishes its own state. */
    void onLlamaCppStatus((status) => {
      if (live) {
        observedStatus = true;
        engineEvents.current += 1;
        setEngine(status);
      }
    })
      .then((unlisten) => {
        if (live) stop = unlisten;
        else unlisten();
      })
      .catch(() => undefined);
    return () => {
      live = false;
      generation.current += 1;
      stop();
    };
  }, []);

  const choose = async () => {
    const attempt = ++generation.current;
    setError(null);
    setBusy("choose");
    setOperation("choose");
    try {
      const picked = await pickGgufFile(resident?.path ?? null);
      if (attempt !== generation.current) return;
      // `null` is a cancelled dialog *or* a browser preview with no dialog plugin. Neither is an error, and
      // the row below already says which of the two this build is.
      if (picked === null) return;
      const next = addLocalModel(models, picked);
      saveLocalModels(next);
      const added = next[0];
      if (added !== undefined) {
        const fit = await localModelHardwareFit(added.path, added.n_gpu_layers);
        if (attempt !== generation.current) return;
        setFits((prev) => ({ ...prev, [added.id]: fit }));
      }
    } catch (cause) {
      if (attempt === generation.current)
        setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      if (attempt === generation.current) {
        setBusy(null);
        setOperation(null);
      }
    }
  };

  const unload = async (model: LocalModel) => {
    const attempt = ++generation.current;
    const observedEvents = engineEvents.current;
    setError(null);
    setBusy(model.id);
    setOperation("unload");
    try {
      /* The only way to give the memory back without quitting. Two settings pages carried tooltips
       * saying "llamacpp_unload is the only way out" while nothing called it — a 27B model in 13.8 GB of
       * RAM had no exit. `llamacppUnload` returns the post-unload status, so the rows move without
       * waiting for the event. */
      const status = await llamacppUnload();
      if (attempt !== generation.current) return;
      if (observedEvents === engineEvents.current) setEngine(status);
    } catch (cause) {
      if (attempt === generation.current)
        setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      if (attempt === generation.current) {
        setBusy(null);
        setOperation(null);
      }
    }
  };

  const load = async (model: LocalModel) => {
    const attempt = ++generation.current;
    const observedEvents = engineEvents.current;
    setError(null);
    setBusy(model.id);
    setOperation("load");
    try {
      const status = await loadMissingModel(model);
      if (attempt !== generation.current) return;
      if (observedEvents !== engineEvents.current) return;
      setEngine(status);
      if (
        selectedModelAvailability({ provider: "llamacpp", model: model.id }, status)?.kind !==
        "ready"
      )
        setError(status.last_error ?? "The selected local model did not become ready.");
    } catch (cause) {
      // The engine's own reason — a bad quant, a file that moved, a port in use. Shown verbatim: this is
      // the one place a user can act on it.
      if (attempt === generation.current)
        setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      if (attempt === generation.current) {
        setBusy(null);
        setOperation(null);
      }
    }
  };

  return (
    <Section
      title="Local models"
      action={
        <Button
          size="sm"
          variant="secondary"
          icon={FolderOpen}
          disabled={busy !== null || !isTauri()}
          title={isTauri() ? undefined : "Local model files require the desktop app."}
          onClick={() => {
            void choose();
          }}
        >
          {busy === "choose" ? "Choosing…" : "Choose a .gguf file"}
        </Button>
      }
    >
      <SettingsCard>
        {models.length === 0 ? (
          <SettingRow
            title="No local model is registered"
            description={
              isTauri()
                ? "Choose a .gguf file above. It is registered by path — the file stays where it is, and llama-server is launched against it on the next load."
                : "Open Model Defaults in the desktop app to register a local model."
            }
            control={<span className="font-mono text-[11px] text-text-3">{MISSING}</span>}
          />
        ) : (
          models.map((model, index) => (
            <ModelRow
              key={model.id}
              model={model}
              isDefault={index === 0}
              fit={fits[model.id] ?? null}
              resident={
                selectedModelAvailability({ provider: "llamacpp", model: model.id }, engine)
                  ?.kind === "ready"
              }
              starting={
                selectedModelAvailability({ provider: "llamacpp", model: model.id }, engine)
                  ?.kind === "starting"
              }
              busy={busy}
              operation={operation}
              onLoad={() => {
                void load(model);
              }}
              onUnload={() => {
                void unload(model);
              }}
              onPromote={() => {
                saveLocalModels(promoteToDefault(models, model.id));
              }}
              onRemove={() => {
                saveLocalModels(removeLocalModel(models, model.id));
              }}
            />
          ))
        )}
      </SettingsCard>
      {error === null ? null : <WarnStrip message={error} />}
    </Section>
  );
}

function ModelRow({
  model,
  isDefault,
  fit,
  resident,
  starting,
  busy,
  operation,
  onLoad,
  onUnload,
  onPromote,
  onRemove,
}: {
  model: LocalModel;
  isDefault: boolean;
  fit: HardwareFit | null;
  /** Is *this* record the one the engine is holding in memory? */
  resident: boolean;
  starting: boolean;
  busy: string | null;
  operation: "load" | "unload" | "choose" | null;
  onLoad: () => void;
  onUnload: () => void;
  onPromote: () => void;
  onRemove: () => void;
}) {
  const quant = deriveQuant(model.path);
  const loading = starting || (busy === model.id && operation === "load");
  return (
    <SettingRow
      title={model.name}
      description={
        /* The full path as the row's `title`: the visible line is the tail, because an absolute weights
         * path is 60–90 characters and would wrap to three lines beside four controls. */
        <span className="font-mono" title={model.path}>
          {[quant, shortPath(model.path), `${String(model.n_gpu_layers ?? 0)} layers on GPU`]
            .filter((part): part is string => typeof part === "string")
            .join(" · ")}
        </span>
      }
      status={
        fit === null ? null : (
          <p role="status" className="font-mono text-[10.5px] text-text-3">
            {fit.reason}
          </p>
        )
      }
      control={
        <>
          {fit === null ? null : (
            <Pill size="sm" tone={FIT_TONE[fit.state]}>
              {fit.state}
            </Pill>
          )}
          {loading ? (
            <Pill size="sm" tone="warn">
              loading
            </Pill>
          ) : resident ? (
            <Pill size="sm" tone="add">
              resident
            </Pill>
          ) : null}
          {isDefault ? (
            <Pill size="sm" tone="accent">
              default
            </Pill>
          ) : (
            <Button
              size="sm"
              variant="ghost"
              icon={Star}
              disabled={busy !== null}
              title="Every surface that asks for this machine's local model reads the first one."
              onClick={onPromote}
            >
              Use by default
            </Button>
          )}
          {loading ? (
            <Button
              size="sm"
              variant="secondary"
              icon={CircleStop}
              disabled={busy !== null && (busy !== model.id || operation !== "load")}
              data-model-id={model.id}
              data-model-action="cancel-load"
              onClick={onUnload}
            >
              {busy === model.id && operation === "unload" ? "Cancelling…" : "Cancel load"}
            </Button>
          ) : resident ? (
            <Button
              size="sm"
              variant="secondary"
              icon={CircleStop}
              disabled={busy !== null}
              title="Stops llama-server and gives the RAM and VRAM back. The registration stays."
              onClick={onUnload}
              data-model-id={model.id}
              data-model-action="unload"
            >
              {busy === model.id ? "Unloading…" : "Unload"}
            </Button>
          ) : (
            <Button
              size="sm"
              variant="secondary"
              icon={Play}
              disabled={busy !== null}
              onClick={onLoad}
              data-model-id={model.id}
              data-model-action="load"
            >
              {busy === model.id ? "Loading…" : "Load"}
            </Button>
          )}
          <Button
            size="sm"
            variant="ghost"
            icon={Trash2}
            disabled={busy !== null}
            title="Removes the registration. The .gguf file on disk is left alone."
            onClick={onRemove}
          >
            Remove
          </Button>
        </>
      }
    />
  );
}
