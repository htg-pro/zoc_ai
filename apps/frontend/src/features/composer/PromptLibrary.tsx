/**
 * The saved-prompt library, as a control on the composer bar — R28.
 *
 * `features/chat/composer/prompt-library.ts` has been tested and unrendered since the rebuild: load,
 * persist, search, and `{{placeholder}}` substitution with a hard failure on a missing value. This is
 * the surface for it, and it holds no rules of its own — the storage key, the normalisation and the
 * substitution are all the module's.
 *
 * ## Placeholders are filled here rather than after insertion
 *
 * `substitutePrompt` throws on a missing value, which is the right contract for a function and a bad
 * experience in a composer. So a template with placeholders renders one field per name and Insert stays
 * disabled until each has something in it — the throw then cannot happen, and the user fills the blanks
 * before the text lands in the draft rather than hunting for `{{ticket}}` in it afterwards.
 */

import { BookMarked, Trash2 } from "lucide-react";
import { useMemo, useState } from "react";

import { IconButton } from "@/components/ui";
import {
  loadPromptLibrary,
  matchesPromptSearch,
  persistPromptLibrary,
  placeholdersOf,
  substitutePrompt,
  type SavedPrompt,
} from "@/features/chat/composer/prompt-library";
import { Menu } from "@/components/ui";
import { cn } from "@/lib/utils";

/** The renderer's storage. `null` in a webview that refuses it, which the module already tolerates. */
function storage(): Storage | null {
  try {
    return globalThis.localStorage ?? null;
  } catch {
    return null;
  }
}

export function PromptLibrary({
  draft,
  onInsert,
}: {
  draft: string;
  onInsert: (text: string) => void;
}) {
  const [prompts, setPrompts] = useState<readonly SavedPrompt[]>(() =>
    loadPromptLibrary(storage()),
  );
  const [search, setSearch] = useState("");
  const [open, setOpen] = useState<SavedPrompt | null>(null);
  const [values, setValues] = useState<Record<string, string>>({});

  const shown = useMemo(
    () => prompts.filter((prompt) => matchesPromptSearch(prompt, search)),
    [prompts, search],
  );

  const commit = (next: readonly SavedPrompt[]) => {
    setPrompts(next);
    persistPromptLibrary(storage(), next);
  };

  const saveDraft = () => {
    const content = draft.trim();
    if (content.length === 0) return;
    const first = content.split("\n")[0] ?? content;
    const prompt: SavedPrompt = {
      id: `prompt-${String(Date.now())}`,
      name: first.length > 48 ? `${first.slice(0, 45)}…` : first,
      content,
      updatedAt: new Date().toISOString(),
    };
    commit([prompt, ...prompts]);
  };

  const names = open === null ? [] : placeholdersOf(open.content);
  const ready = names.every((name) => (values[name] ?? "").trim().length > 0);

  return (
    <Menu
      label="Saved prompts"
      className="min-w-[300px]"
      trigger={
        <IconButton
          icon={BookMarked}
          label="Saved prompts"
          title="Insert a saved prompt, or save this draft"
        />
      }
    >
      <input
        value={search}
        onChange={(event) => {
          setSearch(event.target.value);
        }}
        placeholder="Search saved prompts"
        aria-label="Search saved prompts"
        className="mb-1 w-full rounded-chip border border-border bg-bg-2 p-[6px_8px] font-ui text-[12px] text-text-1 outline-none placeholder:text-text-3 focus:border-accent"
      />

      {shown.length === 0 ? (
        <p className="p-[6px_8px] font-ui text-[11.5px] leading-[1.5] text-text-3">
          {prompts.length === 0
            ? "Nothing saved yet. Type a prompt and use Save draft below."
            : "No saved prompt matches that."}
        </p>
      ) : (
        shown.map((prompt) => (
          <div key={prompt.id} className="flex w-full flex-row items-center gap-1">
            <button
              type="button"
              onClick={() => {
                const placeholders = placeholdersOf(prompt.content);
                if (placeholders.length === 0) {
                  onInsert(prompt.content);
                  return;
                }
                setOpen(prompt);
                setValues({});
              }}
              className={cn(
                "flex min-w-0 flex-1 flex-col items-start gap-[2px] rounded-chip p-[6px_8px] text-left transition-colors duration-fast",
                open?.id === prompt.id ? "bg-bg-3" : "hover:bg-bg-2",
              )}
            >
              <span className="w-full truncate font-ui text-[12px] text-text-1">{prompt.name}</span>
              <span className="w-full truncate font-ui text-[10.5px] text-text-3">
                {prompt.content}
              </span>
            </button>
            <IconButton
              icon={Trash2}
              size={22}
              tone="muted"
              label={`Delete ${prompt.name}`}
              onClick={() => {
                commit(prompts.filter((row) => row.id !== prompt.id));
                if (open?.id === prompt.id) setOpen(null);
              }}
            />
          </div>
        ))
      )}

      {open === null || names.length === 0 ? null : (
        <div className="mt-1 flex w-full flex-col gap-1 border-t border-border pt-2">
          {names.map((name) => (
            <label key={name} className="flex w-full flex-col gap-[3px]">
              <span className="font-ui text-[10.5px] text-text-3">{name}</span>
              <input
                value={values[name] ?? ""}
                onChange={(event) => {
                  setValues((current) => ({ ...current, [name]: event.target.value }));
                }}
                className="w-full rounded-chip border border-border bg-bg-2 p-[5px_8px] font-ui text-[12px] text-text-1 outline-none focus:border-accent"
              />
            </label>
          ))}
          <button
            type="button"
            disabled={!ready}
            title={ready ? undefined : "Fill every placeholder first"}
            onClick={() => {
              onInsert(substitutePrompt(open.content, values));
              setOpen(null);
            }}
            className="mt-1 w-full rounded-chip bg-accent p-[6px_8px] font-ui text-[12px] text-on-accent disabled:bg-bg-3 disabled:text-text-3"
          >
            Insert
          </button>
        </div>
      )}

      <button
        type="button"
        disabled={draft.trim().length === 0}
        title={draft.trim().length === 0 ? "Type something to save" : undefined}
        onClick={saveDraft}
        className="mt-1 w-full rounded-chip border-t border-border p-[7px_8px] text-left font-ui text-[11.5px] text-text-2 transition-colors duration-fast hover:text-text-1 disabled:text-text-3"
      >
        Save draft as a prompt
      </button>
    </Menu>
  );
}
