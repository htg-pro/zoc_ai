/** Ignore-aware content search and exact, selected replacement review in the active workspace. */
import { CaseSensitive, FileText, Regex, Search as SearchIcon, WholeWord } from "lucide-react";
import { useEffect, useRef, useState } from "react";

import { EmptyState, IconButton } from "@/components/ui";
import {
  checkExternalChange,
  isDocumentDirty,
  useDocumentBuffers,
} from "@/features/editor/document-buffers/store";
import { MISSING } from "@/lib/format-elapsed";
import { basename, workspaceRelative } from "@/lib/paths";
import {
  fsSearch,
  workspaceReplaceApply,
  workspaceReplacePreview,
  type ReplaceOptions,
  type SearchResults,
  type WorkspaceReplacePreview,
} from "@/lib/tauri-bridge";
import { cn } from "@/lib/utils";
import { requestOpenFile } from "@/shell/open-file";

const MAX_RESULTS = 500;
const inputClass =
  "min-w-0 flex-1 rounded-chip border border-border bg-bg-2 p-[5px_8px] font-mono text-[11.5px] text-text-1 outline-none placeholder:text-text-3 focus:border-accent";
const globs = (text: string) =>
  text
    .split(",")
    .map((value) => value.trim())
    .filter(Boolean);
const explain = (cause: unknown) => (cause instanceof Error ? cause.message : String(cause));

export function SearchPanel({ workspaceRoot }: { workspaceRoot: string | null }) {
  const [query, setQuery] = useState("");
  const [replacement, setReplacement] = useState("");
  const [includes, setIncludes] = useState("");
  const [excludes, setExcludes] = useState("");
  const [regex, setRegex] = useState(false);
  const [caseSensitive, setCaseSensitive] = useState(false);
  const [wholeWord, setWholeWord] = useState(false);
  const [useGitignore, setUseGitignore] = useState(true);
  const [results, setResults] = useState<SearchResults | null>(null);
  const [review, setReview] = useState<{
    preview: WorkspaceReplacePreview;
    options: ReplaceOptions;
  } | null>(null);
  const [selected, setSelected] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [receipt, setReceipt] = useState<string | null>(null);
  const request = useRef(0);
  const activeRoot = useRef(workspaceRoot);
  activeRoot.current = workspaceRoot;
  const buffers = useDocumentBuffers((state) => state.documents);

  useEffect(() => {
    request.current += 1;
    setResults(null);
    setReview(null);
    setSelected([]);
    setBusy(false);
    setError(null);
    setReceipt(null);
    return () => {
      request.current += 1;
    };
  }, [workspaceRoot]);

  function invalidate() {
    request.current += 1;
    setReview(null);
    setSelected([]);
    setBusy(false);
    setReceipt(null);
  }
  const options: ReplaceOptions = {
    query,
    replacement,
    is_regex: regex,
    case_sensitive: caseSensitive,
    whole_word: wholeWord,
    includes: globs(includes),
    excludes: globs(excludes),
    use_gitignore: useGitignore,
    max_results: MAX_RESULTS,
  };
  async function run(preview = false) {
    if (!workspaceRoot || !query.trim()) return;
    const root = workspaceRoot;
    const identity = ++request.current;
    const current = () => request.current === identity && activeRoot.current === root;
    setBusy(true);
    setError(null);
    setReceipt(null);
    setReview(null);
    setSelected([]);
    try {
      if (preview) {
        const found = await workspaceReplacePreview(options, root);
        if (!current()) return;
        setReview({ preview: found, options });
      } else {
        const found = await fsSearch(options, root);
        if (!current()) return;
        if (!found) throw new Error("Desktop Core did not answer the search.");
        setResults(found);
      }
    } catch (cause) {
      if (current()) setError(explain(cause));
    } finally {
      if (current()) setBusy(false);
    }
  }
  const selectedPaths = new Set(
    review?.preview.files
      .filter((file) => file.matches.some((matched) => selected.includes(matched.id)))
      .map((file) => file.file),
  );
  const blockedBuffer = Object.values(buffers).some(
    (document) =>
      document.workspaceRoot === workspaceRoot &&
      selectedPaths.has(document.path) &&
      (isDocumentDirty(document) ||
        document.saving ||
        document.external !== undefined ||
        document.recovery !== null),
  );
  async function apply() {
    if (!workspaceRoot || !review || !selected.length || blockedBuffer || busy) return;
    const root = workspaceRoot;
    const identity = ++request.current;
    const current = () => request.current === identity && activeRoot.current === root;
    setBusy(true);
    setError(null);
    try {
      // Recheck live buffer state at the click boundary, including edits since the last render.
      if (
        Object.values(useDocumentBuffers.getState().documents).some(
          (document) =>
            document.workspaceRoot === root &&
            selectedPaths.has(document.path) &&
            (isDocumentDirty(document) ||
              document.saving ||
              document.external !== undefined ||
              document.recovery),
        )
      ) {
        throw new Error("Save or resolve affected editor buffers before replacing.");
      }
      const result = await workspaceReplaceApply({
        workspace_root: root,
        proposal_id: review.preview.proposal_id,
        options: review.options,
        match_ids: selected,
      });
      if (!current()) return;
      if (
        result.proposal_id !== review.preview.proposal_id ||
        result.applied_paths.length !== selectedPaths.size ||
        new Set(result.applied_paths).size !== selectedPaths.size ||
        result.replacements !== selected.length ||
        !result.checkpoint_id ||
        result.applied_paths.some((path) => !selectedPaths.has(path))
      )
        throw new Error(
          "The replacement receipt did not match the selected preview. Refresh affected files.",
        );
      setReceipt(
        `Replaced ${String(result.replacements)} matches. Recovery checkpoint: ${result.checkpoint_id}`,
      );
      setReview(null);
      setResults(null);
      setSelected([]);
      await Promise.all(
        Object.values(useDocumentBuffers.getState().documents)
          .filter(
            (document) =>
              document.workspaceRoot === root && result.applied_paths.includes(document.path),
          )
          .map((document) => checkExternalChange(document.key)),
      );
    } catch (cause) {
      if (current()) setError(explain(cause));
    } finally {
      if (current()) setBusy(false);
    }
  }
  function navigate(
    file: string,
    match: {
      line: number;
      column: number;
      end_column?: number;
      start: number;
      end: number;
      text: string;
    },
  ) {
    const bytes = new TextEncoder().encode(match.text);
    const columnAt = (offset: number) =>
      new TextDecoder().decode(bytes.slice(0, offset)).length + 1;
    requestOpenFile(file, {
      line: match.line,
      column: match.end_column === undefined ? columnAt(match.start) : match.column,
      endLine: match.line,
      endColumn: match.end_column ?? columnAt(match.end),
    });
  }
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex w-full shrink-0 flex-col gap-[6px] border-b border-border p-[8px_10px]">
        <div className="flex w-full items-center gap-[4px]">
          <input
            value={query}
            onChange={(event) => {
              invalidate();
              setQuery(event.target.value);
            }}
            onKeyDown={(event) => {
              if (event.key === "Enter") void run();
            }}
            placeholder="Search file contents"
            aria-label="Search file contents"
            className={inputClass}
          />
          <IconButton
            icon={SearchIcon}
            iconSize={13}
            size={24}
            label="Run the search"
            tone="accent"
            disabled={busy || !workspaceRoot || !query.trim()}
            title="Search (Enter)"
            onClick={() => {
              void run();
            }}
          />
        </div>
        <div className="flex w-full items-center gap-[2px]">
          <Toggle
            icon={CaseSensitive}
            on={caseSensitive}
            label="Match case"
            set={(value) => {
              invalidate();
              setCaseSensitive(value);
            }}
          />
          <Toggle
            icon={WholeWord}
            on={wholeWord}
            label="Whole word"
            set={(value) => {
              invalidate();
              setWholeWord(value);
            }}
          />
          <Toggle
            icon={Regex}
            on={regex}
            label="Regular expression"
            set={(value) => {
              invalidate();
              setRegex(value);
            }}
          />
          <span className="ml-auto font-mono text-[10.5px] text-text-3">
            {busy
              ? "working…"
              : results
                ? `${String(results.total)}${results.truncated ? "+" : ""} in ${String(results.files.length)}`
                : ""}
          </span>
        </div>
        <input
          className={inputClass}
          aria-label="Include paths"
          placeholder="Include paths, e.g. src/**/*.ts"
          value={includes}
          onChange={(event) => {
            invalidate();
            setIncludes(event.target.value);
          }}
        />
        <input
          className={inputClass}
          aria-label="Exclude paths"
          placeholder="Exclude paths, comma separated"
          value={excludes}
          onChange={(event) => {
            invalidate();
            setExcludes(event.target.value);
          }}
        />
        <label className="flex items-center gap-2 text-[11px] text-text-2">
          <input
            type="checkbox"
            checked={useGitignore}
            onChange={(event) => {
              invalidate();
              setUseGitignore(event.target.checked);
            }}
          />
          Respect ignore files
        </label>
        <details>
          <summary className="cursor-pointer text-[11.5px] text-text-2">
            Replace selected matches
          </summary>
          <div className="mt-2 flex flex-col gap-2">
            <input
              className={inputClass}
              aria-label="Replacement text"
              placeholder="Replacement text (empty deletes matches)"
              value={replacement}
              onChange={(event) => {
                invalidate();
                setReplacement(event.target.value);
              }}
            />
            <button
              type="button"
              className="rounded-chip border border-border p-1 text-[11px] text-text-1 disabled:opacity-50"
              disabled={busy || !workspaceRoot || !query.trim()}
              onClick={() => {
                void run(true);
              }}
            >
              Preview replacements
            </button>
            {regex && (
              <span className="text-[10px] text-text-3">
                Regex replacements support $1 and named capture groups.
              </span>
            )}
          </div>
        </details>
      </div>
      {error && (
        <p role="alert" className="p-[10px] text-[11.5px] text-del">
          {error}
        </p>
      )}
      {receipt && (
        <p role="status" className="p-[10px] break-words text-[11px] text-text-2">
          {receipt}
        </p>
      )}
      {review ? (
        <div className="zoc-scroll min-h-0 flex-1 overflow-y-auto p-2">
          <p className="mb-2 text-[11px] text-text-2">
            Review {String(review.preview.total)} replacements. Select only the matches to apply.
          </p>
          {review.preview.files.map((file) => (
            <div key={file.file} className="mb-3">
              <p className="break-all text-[11px] text-text-1">
                {workspaceRelative(file.file, workspaceRoot)}
              </p>
              {file.matches.map((matched) => (
                <label
                  key={matched.id}
                  className="my-1 flex items-start gap-2 rounded border border-border p-2 text-[11px]"
                >
                  <input
                    type="checkbox"
                    aria-label={`Replace ${file.file}:${String(matched.line)}:${String(matched.column)}`}
                    disabled={busy}
                    checked={selected.includes(matched.id)}
                    onChange={(event) => {
                      setSelected((ids) =>
                        event.target.checked
                          ? [...ids, matched.id]
                          : ids.filter((id) => id !== matched.id),
                      );
                    }}
                  />
                  <span className="min-w-0">
                    <span className="text-text-3">
                      Line {matched.line}, column {matched.column}
                    </span>
                    <pre className="whitespace-pre-wrap break-words text-del">
                      {matched.before || "(insert)"}
                    </pre>
                    <pre className="whitespace-pre-wrap break-words text-add">
                      {matched.after || "(delete)"}
                    </pre>
                  </span>
                </label>
              ))}
            </div>
          ))}
          {blockedBuffer && (
            <p role="alert" className="mb-2 text-[11px] text-del">
              Save or resolve affected editor buffers before replacing.
            </p>
          )}
          <button
            type="button"
            disabled={busy || !selected.length || blockedBuffer}
            onClick={() => {
              void apply();
            }}
            className="rounded-chip border border-border p-2 text-[11px] text-text-1 disabled:opacity-50"
          >
            Apply {String(selected.length)} selected replacements
          </button>
        </div>
      ) : results === null ? (
        <EmptyState
          icon={SearchIcon}
          title={workspaceRoot ? "Search this workspace" : "Choose a workspace"}
          hint="Type a string and press Enter. Matches are grouped by file; path constraints limit search and replacement."
        />
      ) : results.files.length === 0 ? (
        <EmptyState
          icon={SearchIcon}
          title="No matches"
          hint="Nothing in the included files matched."
        />
      ) : (
        <div className="zoc-scroll flex min-h-0 flex-1 flex-col overflow-y-auto p-[6px]">
          {results.files.map((file) => (
            <div key={file.file} className="flex w-full flex-col">
              <button
                type="button"
                onClick={() => {
                  requestOpenFile(file.file);
                }}
                title={file.file}
                className="flex w-full items-center gap-[6px] rounded p-[4px_6px] text-left hover:bg-bg-2"
              >
                <FileText size={12} className="shrink-0 text-text-3" aria-hidden />
                <span className="truncate text-[11.5px] text-text-1">{basename(file.file)}</span>
                <span className="min-w-0 flex-1 truncate font-mono text-[10px] text-text-3">
                  {workspaceRelative(file.file, workspaceRoot) || MISSING}
                </span>
                <span className="text-[10px] text-text-3">{file.matches.length}</span>
              </button>
              {file.matches.slice(0, 20).map((match) => (
                <button
                  key={`${file.file}:${String(match.line)}:${String(match.column)}`}
                  type="button"
                  onClick={() => {
                    navigate(file.file, match);
                  }}
                  className="flex items-baseline gap-[8px] rounded p-[2px_6px_2px_24px] text-left hover:bg-bg-2"
                >
                  <span className="text-[10px] text-text-3">{match.line}</span>
                  <span className="truncate font-mono text-[10.5px] text-text-2">
                    {match.text.trim()}
                  </span>
                </button>
              ))}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
function Toggle({
  icon: Icon,
  on,
  label,
  set,
}: {
  icon: typeof SearchIcon;
  on: boolean;
  label: string;
  set: (next: boolean) => void;
}) {
  return (
    <button
      type="button"
      aria-pressed={on}
      aria-label={label}
      title={label}
      onClick={() => {
        set(!on);
      }}
      className={cn(
        "inline-flex size-[22px] shrink-0 items-center justify-center rounded-chip",
        on ? "bg-accent-soft text-accent" : "text-text-3 hover:bg-bg-2",
      )}
    >
      <Icon size={12} strokeWidth={1.9} aria-hidden />
    </button>
  );
}
