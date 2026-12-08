/**
 * The resident local model, and one writer for its launch parameters.
 *
 * Three settings pages edit the same record — Hardware's GPU offload, Advanced's "Model runtime", Model
 * Defaults' "Context & memory" — and 05-settings-pages.md §5.14 is explicit about what that has to mean:
 * "These share the same store slice as onboarding step 5 and Model Defaults → Context & memory: one
 * value, three surfaces, no drift." The slice is `lib/local-models.ts`, whose records
 * `llama_server.rs` launches the engine from, so a value written here is a flag on the next `-ngl`.
 *
 * "Resident" is the first record rather than a selection, because that is what the rest of the app
 * already assumes: `loadLocalModels()[0]` is the model the picker defaults to and the supervisor loads.
 * With no model configured every caller renders `—` instead of editing a record that does not exist.
 */

import { useEffect, useState } from "react";

import { loadLocalModels, saveLocalModels, subscribeLocalModels, type LocalModel } from "@/lib/local-models";

export function useLocalModels(): LocalModel[] {
  const [models, setModels] = useState(loadLocalModels);
  useEffect(() => subscribeLocalModels(() => setModels(loadLocalModels())), []);
  return models;
}

/** The record the engine loads, or `null` when none is configured. */
export function useResidentModel(): LocalModel | null {
  return useLocalModels()[0] ?? null;
}

/** Patch that record in place, leaving every other model untouched. */
export function patchResidentModel(patch: Partial<LocalModel>): void {
  const models = loadLocalModels();
  const resident = models[0];
  if (resident === undefined) return;
  saveLocalModels([{ ...resident, ...patch }, ...models.slice(1)]);
}
