/**
 * The composer, once, for both chat boxes.
 *
 * There were two: the Working Page's (§2.2 — model, mode, effort, attachments, approvals) and Agent
 * Chat's dock (§2.3 — a textarea, an attach button and Send). The second was missing everything the
 * first had *and* everything the logic modules under `features/chat/composer/` were written for, which
 * is where the "the chat box does nothing" complaint comes from: `mention-query.ts`,
 * `mention-index.ts`, `prompt-library.ts`, `voice-input.ts`, `submission-gate.ts` and
 * `mode-consequence.ts` were all tested and all orphaned.
 *
 * So this component is the renderer for those modules and nothing else. It computes no ranking, no
 * refusal sentence and no mode consequence of its own — every one of those is an import, so what the
 * popover shows and what the tests assert cannot drift.
 *
 * ## Controlled, because the draft belongs to the screen
 *
 * `working-page-store.prompt` and `agent-chat-store.reply` are module singletons precisely so a draft
 * survives a route change. A store inside this component would take that away, so the text is a prop
 * and the transient parts (which popover is open, which row is selected, whether the microphone is
 * live) are local state — they are UI, and they should die with the unmount.
 *
 * ## Why Enter is handled here and not by the shortcut registry
 *
 * 06-polish.md §6.2 keeps Enter and Shift+Enter `where: "element"` for exactly this reason: while the
 * popover is open Enter *inserts* rather than sends, and a window-level listener would send on a
 * keystroke the user aimed at a menu row. `sendsOnKey` still owns which chord sends when no popover is
 * open, so §5.3's "Send message with" holds in both boxes.
 */

import { Bot, CornerDownLeft, Plus, Square, X } from "lucide-react";
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactNode,
  type MutableRefObject,
} from "react";

import { Chip, IconButton, Menu, MenuItem, MenuNote } from "@/components/ui";
import {
  buildMentionIndex,
  clampSelection,
  groupByCategory,
  nextSelection,
  MENTION_DEBOUNCE_MS,
  type MentionCandidate,
  type MentionCategory,
  type MentionResult,
} from "@/features/chat/composer/mention-index";
import { applyMention, detectMentionQuery } from "@/features/chat/composer/mention-query";
import { modeConsequence } from "@/features/chat/composer/mode-consequence";
import { checkSubmission, refusalIsWorthStating } from "@/features/chat/composer/submission-gate";
import { absPathOf, mentionCandidates } from "@/features/composer/mention-candidates";
import { PromptLibrary } from "@/features/composer/PromptLibrary";
import { VoiceButton } from "@/features/composer/VoiceButton";
import { useShortcuts } from "@/keyboard/shortcuts";
import { workspaceRelative } from "@/lib/paths";
import { AGENT_MODES, type AgentMode } from "@/lib/prepare-agent-run";
import { sendsOnKey } from "@/lib/settings";
import { matchSlash, resolveSlashCommand, type SlashCommand } from "@/lib/slash-commands";
import { cn } from "@/lib/utils";
import { attachMentioned } from "@/screens/working-page-actions";
import { MODE_LABEL, type Attachment } from "@/screens/working-page-store";
import { useCurrentFile } from "@/shell/open-file";
import { filePaths, useTree } from "@/shell/tree-store";

/** The label a category's group heading shows. */
const CATEGORY_LABEL: Record<MentionCategory, string> = {
  files: "Files",
  symbols: "Symbols",
  terminal: "Terminal",
  docs: "Docs",
};

export interface ComposerProps {
  value: string;
  onChange: (next: string) => void;
  /** Send. Called only once the gate permits it. */
  onSubmit: () => void;
  /** The attach button — a real file picker, per screen. */
  onAttach: (paths?: readonly string[]) => void;
  browserFiles?: boolean;
  readOnly?: boolean;
  attachments: readonly Attachment[];
  onRemoveAttachment: (token: string) => void;
  mode: AgentMode;
  onModeChange: (mode: AgentMode) => void;
  /** Composed onto the mode for the consequence line. */
  approvals: "ask" | "allowlist" | "sandboxed" | "all";
  workspaceRoot: string | null;
  /** A run is producing right now. Changes what Send means, and shows the queue count. */
  live?: boolean;
  /** How many messages are waiting for the run to end. */
  queued?: number;
  /** Pending text is part of a follow-up even when the current draft is empty. */
  queuedText?: string;
  sending?: boolean;
  /**
   * Why sending is impossible for a reason outside the draft — no model resident, most often.
   * Rendered on the button as a title and disables it; §6.1's degraded state.
   */
  blocked?: string | null;
  placeholder: string;
  ariaLabel: string;
  /** `page` is §2.2's 96px box; `dock` is §2.3's single-line one that grows to 120. */
  variant?: "page" | "dock";
  /** Extra controls for the bar — the Working Page's effort chip. */
  children?: ReactNode;
  /** The far right of the bar, before Send — the Working Page's "Enter to send". */
  trailing?: ReactNode;
  /** The send button's tooltip while it is *enabled*. `blocked` wins when it is not. */
  sendTitle?: string;
  /** The line under the box. The screens word it differently, so neither wins. */
  hint?: ReactNode;
  /**
   * The textarea itself, for a caller that has to focus it — §2.2's quick-start chips fill the draft
   * and then put the caret in it. Shared rather than internal-only so the screen does not have to
   * reach into the DOM for a node this component owns.
   */
  boxRef?: MutableRefObject<HTMLTextAreaElement | null>;
}

const SIZES = { page: { min: 96, max: 240 }, dock: { min: 21, max: 120 } } as const;

export function Composer({
  value,
  onChange,
  onSubmit,
  onAttach,
  browserFiles = false,
  readOnly = false,
  attachments,
  onRemoveAttachment,
  mode,
  onModeChange,
  approvals,
  workspaceRoot,
  live = false,
  queued = 0,
  queuedText = "",
  sending = false,
  blocked = null,
  placeholder,
  ariaLabel,
  variant = "dock",
  children,
  trailing,
  sendTitle,
  hint,
  boxRef,
}: ComposerProps) {
  const tree = useTree();
  const [filePickerOpen, setFilePickerOpen] = useState(false);
  const [fileQuery, setFileQuery] = useState("");
  const files =
    filePickerOpen && workspaceRoot && tree.root === workspaceRoot
      ? filePaths(tree).filter((path) =>
          workspaceRelative(path, workspaceRoot)
            .toLowerCase()
            .includes(fileQuery.trim().toLowerCase()),
        )
      : [];
  const attach = () => {
    if (readOnly) return;
    if (browserFiles) {
      setFileQuery("");
      setFilePickerOpen(true);
    } else onAttach();
  };
  useShortcuts("chat", { "chat.attach": readOnly ? undefined : attach });
  const attachButton = (
    <IconButton
      icon={Plus}
      label="Attach files"
      title="Attach files from this workspace"
      onClick={browserFiles ? undefined : attach}
    />
  );
  const filePicker = readOnly ? null : browserFiles ? (
    <Menu
      label="Choose a workspace file"
      trigger={attachButton}
      open={filePickerOpen}
      onOpenChange={(open) => {
        setFilePickerOpen(open);
        if (open) setFileQuery("");
      }}
      className="w-[min(320px,calc(100vw-24px))]"
    >
      <input
        type="search"
        aria-label="Filter workspace files"
        placeholder="Filter workspace files"
        value={fileQuery}
        onChange={(event) => setFileQuery(event.target.value)}
        className="rounded-control border border-border-2 bg-bg-2 px-2 py-1 font-ui text-[12px] text-text-1"
      />
      <div className="zoc-scroll max-h-[220px] overflow-y-auto">
        {files.slice(0, 100).map((path) => (
          <MenuItem key={path} selected={false} onPick={() => onAttach([path])}>
            {workspaceRelative(path, workspaceRoot)}
          </MenuItem>
        ))}
      </div>
      {files.length === 0 ? (
        <MenuNote>
          {tree.error ??
            (tree.loading
              ? "Reading workspace files…"
              : workspaceRoot
                ? "No matching workspace files."
                : "Start the gateway with a workspace to attach files.")}
        </MenuNote>
      ) : null}
      {files.length > 100 ? <MenuNote>Type to narrow the file list.</MenuNote> : null}
    </Menu>
  ) : (
    attachButton
  );
  const own = useRef<HTMLTextAreaElement>(null);
  const box = boxRef ?? own;
  const openFile = useCurrentFile();
  const [caret, setCaret] = useState(0);
  const [results, setResults] = useState<readonly MentionResult[]>([]);
  const [selection, setSelection] = useState(-1);
  const [refusal, setRefusal] = useState<string | null>(null);

  /* The mention token under the caret, recomputed on every render rather than stored: it is a pure
   * function of two pieces of state that are already here, and a third copy could disagree with them. */
  const query = detectMentionQuery(value, caret);
  const slash = slashPrefix(value, caret);
  /* The two primitives the effects below key on. Extracted so the dependency arrays hold values rather
   * than expressions — a `query === null` in a dep list is a fact the linter cannot check statically. */
  const mentionOpen = query !== null;
  const needle = query?.query ?? "";

  /* The candidate snapshot, built once per popover session.
   *
   * `mentionCandidates` walks the tree store and may read one file for its outline, so doing it per
   * keystroke would be a read per keystroke. The snapshot is refreshed when its scope changes:
   * Its resolution triggers the debounced search even when the user stops typing while it loads. */
  const [candidates, setCandidates] = useState<readonly MentionCandidate[] | null>(null);
  useEffect(() => {
    if (!mentionOpen) {
      setCandidates(null);
      return;
    }
    setCandidates(null);
    let cancelled = false;
    void mentionCandidates(openFile).then((rows) => {
      if (!cancelled) setCandidates(rows);
    });
    return () => {
      cancelled = true;
    };
  }, [mentionOpen, openFile, workspaceRoot]);

  /* R12.4's 60 ms: the debounce is the component's, and the search is the index's. */
  useEffect(() => {
    if (!mentionOpen) {
      setResults([]);
      setSelection(-1);
      return;
    }
    const id = setTimeout(() => {
      const index = buildMentionIndex(candidates ?? []);
      const found = index.search(needle);
      setResults(found);
      setSelection((current) => clampSelection(current, found.length));
    }, MENTION_DEBOUNCE_MS);
    return () => {
      clearTimeout(id);
    };
  }, [mentionOpen, needle, candidates]);

  useEffect(() => {
    setSelection((current) => clampSelection(current, slash.length));
  }, [slash.length]);

  // Measured, not counted: a soft-wrapped line is not a newline. jsdom reports 0 and clamps to `min`.
  useEffect(() => {
    const el = box.current;
    if (el === null) return;
    const { min, max } = SIZES[variant];
    el.style.height = "auto";
    el.style.height = `${String(Math.min(max, Math.max(min, el.scrollHeight)))}px`;
  }, [value, variant, box]);

  const rows: readonly PopupRow[] = mentionOpen
    ? groupByCategory(results).flatMap((group) => [
        { kind: "heading" as const, label: CATEGORY_LABEL[group.category] },
        ...group.results.map((result) => ({
          kind: "mention" as const,
          candidate: result.candidate,
        })),
      ])
    : slash.map((command) => ({ kind: "slash" as const, command }));

  /** Only the pickable rows are selectable, so a heading can never be "chosen". */
  const picks = rows.filter((row) => row.kind !== "heading");
  const popupOpen = picks.length > 0 && (query !== null || slash.length > 0);

  const write = useCallback(
    (text: string, nextCaret: number) => {
      onChange(text);
      setCaret(nextCaret);
      // The DOM caret has to be moved after React has written the value, or the browser puts it at the
      // end of the new text and the next `@` scans the wrong token.
      requestAnimationFrame(() => {
        const el = box.current;
        if (el === null) return;
        el.focus();
        el.setSelectionRange(nextCaret, nextCaret);
      });
    },
    [onChange, box],
  );

  const pick = useCallback(
    (index: number) => {
      const row = picks[index];
      if (row === undefined) return;
      if (row.kind === "slash") {
        const resolved = resolveSlashCommand(row.command, {
          activeFile: openFile,
          // No editor selection exists outside the read-only viewer, and the viewer does not publish
          // one. A selection-target command therefore acts on the file, which is what its own
          // fallback sentence says.
          selectedCode: null,
        });
        if (resolved.contextFile !== null && openFile !== null) {
          attachMentioned(openFile, resolved.contextFile.token);
        }
        write(resolved.prompt, resolved.prompt.length);
        // `/explain` is an Ask command and `/fix` an Agent one — the command carries the mode it needs.
        onModeChange(resolved.mode);
        return;
      }
      const candidate = row.candidate;
      // A symbol resolves to the file that holds it, with the name left as prose after the token: the
      // Gateway's mention pattern stops at the space, so the model gets both the file and the symbol.
      const replacement =
        candidate.category === "symbols" ? `${candidate.ref} ${candidate.label}` : candidate.ref;
      const start = query?.start ?? caret;
      const applied = applyMention(value, start, caret, replacement);
      const path = absPathOf(candidate);
      if (path !== null) attachMentioned(path, candidate.ref);
      write(applied.text, applied.caret);
    },
    [picks, query?.start, caret, value, write, openFile, onModeChange],
  );

  const submit = () => {
    const draft = live ? value : [queuedText, value].filter(Boolean).join("\n\n");
    const verdict = checkSubmission({ mode, workspaceRoot, draft });
    if (!verdict.permitted) {
      setRefusal(refusalIsWorthStating(verdict) ? verdict.message : null);
      return;
    }
    setRefusal(null);
    onSubmit();
  };

  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (readOnly) return;
    // Enter confirms characters in IME input; it must not send or insert a popup row.
    if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
    if (popupOpen) {
      if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        event.preventDefault();
        setSelection((current) =>
          nextSelection(current, picks.length, event.key === "ArrowDown" ? 1 : -1),
        );
        return;
      }
      if (event.key === "Enter" || event.key === "Tab") {
        event.preventDefault();
        pick(selection < 0 ? 0 : selection);
        return;
      }
      if (event.key === "Escape") {
        event.preventDefault();
        // Closing is "there is no active query", and the query is derived from the caret — so the way
        // to close is to leave the token, which a trailing space does without deleting anything.
        write(`${value.slice(0, caret)} ${value.slice(caret)}`, caret + 1);
        return;
      }
    }
    if (!sendsOnKey(event)) return;
    event.preventDefault();
    if (blocked === null && !sending) submit();
  };

  const sync = (element: HTMLTextAreaElement) => {
    setCaret(element.selectionStart);
  };

  const consequence = modeConsequence(mode, approvals === "all" ? "auto" : "ask");
  const sizes = SIZES[variant];

  return (
    <div className="relative flex w-full flex-col gap-[8px]">
      {refusal === null ? null : (
        <p role="alert" className="w-full font-ui text-[11.5px] leading-[17px] text-del">
          {refusal}
        </p>
      )}
      {refusal === null && blocked && value.trim() ? (
        <p role="status" className="font-ui text-[11.5px] text-text-2">
          {blocked}
        </p>
      ) : null}

      {popupOpen && !readOnly ? (
        <MentionPopup rows={rows} picks={picks} selection={selection} onPick={pick} />
      ) : null}

      <div
        className={cn(
          "w-full border border-border bg-bg-2 focus-within:border-accent",
          variant === "page"
            ? "rounded-[12px] focus-within:ring-[3px] focus-within:ring-accent-soft"
            : "flex items-end gap-[9px] rounded-[10px] p-[10px_12px]",
        )}
      >
        {variant === "dock" ? filePicker : null}

        <textarea
          ref={box}
          value={value}
          readOnly={readOnly}
          aria-label={ariaLabel}
          placeholder={placeholder}
          spellCheck={false}
          rows={variant === "dock" ? 1 : undefined}
          style={{ minHeight: sizes.min }}
          onChange={(event) => {
            onChange(event.target.value);
            setRefusal(null);
            sync(event.target);
          }}
          onKeyUp={(event) => sync(event.currentTarget)}
          onClick={(event) => sync(event.currentTarget)}
          onSelect={(event) => sync(event.currentTarget)}
          onKeyDown={onKeyDown}
          className={cn(
            "resize-none bg-transparent font-ui text-text-1 outline-none placeholder:text-text-3",
            variant === "page"
              ? "w-full p-[16px] text-[14px] leading-[1.55]"
              : "min-w-0 flex-1 self-center text-[13px] leading-[21px]",
          )}
        />

        {!readOnly && attachments.length > 0 && variant === "page" ? (
          <AttachmentChips files={attachments} onRemove={onRemoveAttachment} />
        ) : null}

        {variant === "page" ? (
          <div className="flex h-[44px] flex-row items-center gap-[7px] border-t border-border p-[9px_11px]">
            {filePicker}
            {!readOnly && (
              <>
                <ModeChip mode={mode} onModeChange={onModeChange} sentence={consequence.sentence} />
                {children}
                <PromptLibrary draft={value} onInsert={(text) => write(text, text.length)} />
                <VoiceButton onTranscript={(text) => write(text, text.length)} />
              </>
            )}
            <div className="h-[1px] flex-1" />
            {trailing}
            <SendButton
              live={live}
              queued={queued}
              sending={sending}
              blocked={blocked}
              sendTitle={sendTitle}
              onClick={submit}
            />
          </div>
        ) : (
          <>
            {children}
            {!readOnly && (
              <>
                <ModeChip mode={mode} onModeChange={onModeChange} sentence={consequence.sentence} />
                <PromptLibrary draft={value} onInsert={(text) => write(text, text.length)} />
                <VoiceButton onTranscript={(text) => write(text, text.length)} />
              </>
            )}
            {trailing}
            <SendButton
              live={live}
              queued={queued}
              sending={sending}
              blocked={blocked}
              sendTitle={sendTitle}
              onClick={submit}
            />
          </>
        )}
      </div>

      {!readOnly && attachments.length > 0 && variant === "dock" ? (
        <AttachmentChips files={attachments} onRemove={onRemoveAttachment} />
      ) : null}

      {hint === undefined ? null : (
        <div className="flex w-full items-center gap-[14px]">{hint}</div>
      )}
    </div>
  );
}

type PopupRow =
  | { kind: "heading"; label: string }
  | { kind: "mention"; candidate: MentionCandidate }
  | { kind: "slash"; command: SlashCommand };

/**
 * The `@` and `/` popover.
 *
 * One list for both, because they are the same interaction: a filtered set of rows, one selected, Enter
 * commits. `aria-activedescendant` rather than moving focus — focus stays in the textarea, which is
 * what lets the user keep typing to narrow the list.
 */
function MentionPopup({
  rows,
  picks,
  selection,
  onPick,
}: {
  rows: readonly PopupRow[];
  picks: readonly PopupRow[];
  selection: number;
  onPick: (index: number) => void;
}) {
  const active = Math.max(0, selection);
  return (
    <div
      role="listbox"
      aria-label="Insert a reference"
      className="absolute bottom-full left-0 z-40 mb-2 max-h-[280px] w-[min(520px,100%)] overflow-y-auto rounded-[11px] border border-border-2 bg-bg-1 p-[5px] shadow-2xl"
    >
      {rows.map((row) => {
        if (row.kind === "heading") {
          return (
            <p
              key={`heading:${row.label}`}
              className="px-2 pb-1 pt-1.5 font-ui text-[9.5px] font-semibold uppercase tracking-[0.07em] text-text-3"
            >
              {row.label}
            </p>
          );
        }
        const index = picks.indexOf(row);
        const selected = index === active;
        const key = row.kind === "mention" ? row.candidate.id : `slash:${row.command.name}`;
        const label = row.kind === "mention" ? row.candidate.label : `/${row.command.name}`;
        const detail = row.kind === "mention" ? row.candidate.detail : row.command.summary;
        return (
          <button
            key={key}
            type="button"
            role="option"
            aria-selected={selected}
            // The pointer must not take focus off the textarea, or the caret the insertion needs is gone.
            onMouseDown={(event) => {
              event.preventDefault();
            }}
            onClick={() => onPick(index)}
            className={cn(
              "flex w-full flex-row items-center gap-[8px] rounded-chip p-[6px_8px] text-left transition-colors duration-fast",
              selected ? "bg-bg-3" : "hover:bg-bg-2",
            )}
          >
            <span className="shrink-0 font-ui text-[12px] text-text-1">{label}</span>
            {detail === undefined ? null : (
              <span className="min-w-0 truncate font-mono text-[10.5px] text-text-3">{detail}</span>
            )}
          </button>
        );
      })}
    </div>
  );
}

/** The mode chip, which used to be inert in the dock and a menu on the page. Now one control. */
function ModeChip({
  mode,
  onModeChange,
  sentence,
}: {
  mode: AgentMode;
  onModeChange: (mode: AgentMode) => void;
  sentence: string;
}) {
  return (
    <Menu
      label="Mode"
      trigger={
        <Chip icon={Bot} menu title={sentence}>
          {MODE_LABEL[mode]}
        </Chip>
      }
    >
      {AGENT_MODES.map((choice: AgentMode) => (
        <MenuItem key={choice} selected={choice === mode} onPick={() => onModeChange(choice)}>
          {MODE_LABEL[choice]}
        </MenuItem>
      ))}
      {/* What the current pair actually does — `mode-consequence.ts`, not a sentence written here. */}
      <MenuNote>{sentence}</MenuNote>
    </Menu>
  );
}

/**
 * Send, or queue.
 *
 * While a run is live the same control still works: the screen decides whether that means a steer or a
 * queued follow-up, and the count is what tells the user which happened.
 */
function SendButton({
  live,
  queued,
  sending,
  blocked,
  sendTitle,
  onClick,
}: {
  live: boolean;
  queued: number;
  sending: boolean;
  blocked: string | null;
  sendTitle?: string;
  onClick: () => void;
}) {
  return (
    <span className="flex shrink-0 flex-row items-center gap-[6px]">
      {queued > 0 ? (
        <span
          className="font-mono text-[10.5px] text-text-3"
          title={`${String(queued)} waiting for the run to end`}
        >
          {`+${String(queued)}`}
        </span>
      ) : null}
      <IconButton
        icon={live ? Square : CornerDownLeft}
        // "Send" in both states: the accessible name is what a control *is*, and a run in progress
        // changes where the text goes rather than what the button does. The difference is in the title.
        label="Send"
        tone="accent"
        bordered
        disabled={sending || blocked !== null}
        title={blocked ?? (live ? "Send this to the run in progress" : sendTitle)}
        onClick={onClick}
      />
    </span>
  );
}

function AttachmentChips({
  files,
  onRemove,
}: {
  files: readonly Attachment[];
  onRemove: (token: string) => void;
}) {
  return (
    <div className="flex w-full flex-row flex-wrap items-center gap-[6px] p-[0px_11px_9px_11px]">
      {files.map((file) => (
        <span
          key={file.token}
          title={file.path}
          className="inline-flex shrink-0 items-center gap-[6px] rounded-chip border border-border-2 bg-bg-3 p-[4px_7px] font-mono text-[11px] leading-none text-text-2"
        >
          {file.name}
          <button
            type="button"
            aria-label={`Remove ${file.name}`}
            onClick={() => {
              onRemove(file.token);
            }}
            className="text-text-3 transition-colors duration-fast hover:text-text-1"
          >
            <X size={11} strokeWidth={2.2} aria-hidden />
          </button>
        </span>
      ))}
    </div>
  );
}

/**
 * The `/command` prefix under the caret, or an empty list.
 *
 * A slash command is only ever the whole draft's first token — `matchSlash` resolves against the file
 * or the selection, not against surrounding prose — so this deliberately does not scan mid-text the way
 * `detectMentionQuery` does. Once a space is typed the command has been chosen or abandoned.
 */
function slashPrefix(value: string, caret: number): readonly SlashCommand[] {
  if (!value.startsWith("/")) return [];
  const firstBreak = value.search(/\s/u);
  if (firstBreak !== -1 && caret > firstBreak) return [];
  return matchSlash(value.slice(0, firstBreak === -1 ? value.length : firstBreak));
}
