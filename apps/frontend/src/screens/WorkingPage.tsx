/**
 * The Working Page — 02-main-screens.md §2.2, drawn from `html/app-screens.html` frame 02 and
 * `png/02-working-page.png`.
 *
 * A pure render of `working-page-store.ts`, with every action in `working-page-actions.ts`. The
 * screen holds two pieces of local state and no third: which textarea height the draft needs, and
 * whichever chip menu is open. Everything else is in the store, which is why the composer survives
 * the sidebar switching to Overview and back.
 *
 * ## Where the export overrides §2.2's prose, and the export wins
 *
 * The brief was written before the frames were drawn, and the two disagree in eleven places. Each is
 * resolved to what is drawn:
 *
 * | §2.2 says | The export draws | Here |
 * |---|---|---|
 * | stack gap 18 | `gap-[16px]` | 16 |
 * | composer radius 10 | `rounded-[12px]` | 12 |
 * | (nothing) | composer focused: accent outline + 3px accent-soft glow | on `:focus-within` |
 * | attach icon `paperclip` | `plus` | `plus` |
 * | send icon `arrow-up` | `corner-down-left` | `corner-down-left` |
 * | chip "Effort" | "Auto" | "Auto" — the absence of a preference, not a level |
 * | "Approvals: default" | "Default approvals" | "Default approvals" |
 * | "Interactive" toggleable | a chevron, i.e. a menu | **not reproduced** — see below |
 * | model chip "…· Q4_K_M" | the bare model name | bare name; the quant is the status bar's |
 * | "New session in" 12px | `text-[16px]` | 16 |
 * | above the 238px dock | `p-[…_238px_…]` | **not reproduced** |
 *
 * The last row is the one worth spelling out. The export's frames are 1000px tall with the dock
 * authored `absolute top-[722px]`, so its 238px bottom padding is how a design tool reserves space
 * for an overlay. `AppShell` puts the real `TerminalDock` in flow, so reproducing that padding would
 * subtract the dock's height twice and float the composer above the middle of the column.
 *
 * ## The one thing drawn here that no producer can fill
 *
 * **"Interactive"** is drawn in the export and is **not reproduced**. The Gateway's `AgentRunRequest`
 * has eighteen fields and interactivity is not one of them, so there is nothing to send and nothing to
 * read back. It was drawn inert with a title saying so, and that was the wrong call: beside the working
 * Approvals chip it is the same shape, size and colour, so it reads as a button whose click does
 * nothing — the same mistake the "Auto" effort chip made, and fixed the same way. Fidelity to a drawing
 * does not extend to drawing a control that cannot work; adding the chip back needs a field on the run
 * request first.
 *
 * ## And the one that is real but misnamed
 *
 * **"New worktree"** — real, but not a worktree. The box sends `review_changes`, and the Gateway's
 *   pipeline answers it with `mkdtemp` + `copytree` and a review gate before anything is applied. The
 *   drawn label is kept (fidelity is the mandate) and the title names the actual effect. The genuine
 *   `worktree_create` command exists but belongs to the agent-runtime transport, bound at slot grant
 *   by `/workspace/isolate` — a different path from the one this screen posts to.
 *
 * ## Why the chips are local
 *
 * The export draws four chip skins here and the shared `Chip` primitive matches none of them: it is
 * mono, `bg-3`, `border-2`, fixed 25px, with one icon size. Adding four variants to a primitive that
 * every other screen's tests already pin would be a wider change than the table below, which is the
 * whole of the difference.
 *
 * The option-chip labels use the meta token, which meets the normal-text contrast threshold
 * even at the export's small 11.5px size.
 */

import {
  ArrowUpCircle,
  Bug,
  Check,
  ChevronDown,
  Compass,
  Folder,
  Gauge,
  GitBranch,
  ShieldCheck,
  Sparkles,
  type LucideIcon,
} from "lucide-react";
import { forwardRef, useRef, type ButtonHTMLAttributes, type ReactNode } from "react";

import { Menu, MenuItem } from "@/components/ui";
import { Composer } from "@/features/composer/Composer";
import { saveWorkingDraft, setWorkingPrompt } from "@/features/chat/working-session-draft";
import { cn } from "@/lib/utils";
import type { AgentMode } from "@/lib/prepare-agent-run";
import {
  attachFiles,
  chooseWorkspace,
  removeAttachment,
  setApprovals,
  submitWorkingPage,
} from "@/screens/working-page-actions";
import {
  APPROVAL_CHOICES,
  APPROVALS_LABEL,
  EFFORT_CHOICES,
  EFFORT_LABEL,
  effortEnabled,
  patchWorkingPage,
  runGate,
  useWorkingPage,
  workspaceLabel,
} from "@/screens/working-page-store";
import { currentViewerContext } from "@/lib/viewer-context";
import { FIXED_BROWSER_WORKSPACE } from "@/lib/tauri-bridge";
import { sendShortcutLabel, SEND_WITH_KEY } from "@/lib/settings";
import { useStringSetting } from "@/lib/use-setting";
import { openSettings } from "@/features/settings/settingsNav";
import { useEditorStatus } from "@/shell/runtime";

/**
 * The export's four chip skins, as the only difference between them.
 *
 * `icon`/`chev` are px, straight off the frame: the context chips carry a 13px glyph and a 12px
 * chevron, the option chips 12 and 11. That one-pixel step is drawn, so it is kept.
 */
const VARIANT: Record<
  "context" | "bar" | "option" | "quick",
  { box: string; icon: number; chev: number }
> = {
  context: {
    box: "border-border bg-bg-2 text-[13.5px] text-text-1 hover:border-border-2",
    icon: 13,
    chev: 12,
  },
  bar: {
    box: "border-transparent bg-transparent text-[12px] text-text-2 hover:bg-bg-3",
    icon: 13,
    chev: 12,
  },
  option: {
    box: "border-transparent bg-transparent text-[11.5px] text-text-3 hover:bg-bg-3 hover:text-text-2",
    icon: 12,
    chev: 11,
  },
  quick: {
    box: "border-border bg-bg-1 text-[11.5px] text-text-2 hover:border-border-2 hover:text-text-1",
    icon: 12,
    chev: 12,
  },
};

const CHIP_BASE =
  "inline-flex shrink-0 items-center gap-[6px] rounded-chip border p-[5px_9px] font-ui leading-none transition-colors duration-fast ease-out disabled:pointer-events-none";

interface ChipletProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  variant: keyof typeof VARIANT;
  icon: LucideIcon;
  /** The one place a glyph is tinted apart from its label: the model chip's accent sparkle. */
  iconClass?: string;
  /** Renders the trailing chevron, which is the export's mark for "this opens something". */
  menu?: boolean;
  mono?: boolean;
  children: ReactNode;
}

/**
 * One chip, in one of the four drawn skins.
 *
 * `forwardRef` and the `...rest` spread are both load-bearing: every menu below is a
 * `Popover.Trigger asChild`, and Radix hands its trigger a ref plus `aria-expanded`,
 * `aria-haspopup` and `data-state`. Swallowing them would leave the popper unanchored, drop
 * the return-focus-to-trigger on Escape, and tell a screen reader nothing about the menu.
 */
const Chiplet = forwardRef<HTMLButtonElement, ChipletProps>(function Chiplet(
  { variant, icon: Icon, iconClass, menu = false, mono = false, className, children, ...rest },
  ref,
) {
  const skin = VARIANT[variant];
  return (
    <button
      ref={ref}
      type="button"
      {...rest}
      className={cn(
        CHIP_BASE,
        skin.box,
        mono && "font-mono",
        rest.disabled && "cursor-default",
        className,
      )}
    >
      <Icon size={skin.icon} strokeWidth={1.9} className={iconClass} aria-hidden />
      <span className="truncate">{children}</span>
      {menu ? <ChevronDown size={skin.chev} strokeWidth={1.9} aria-hidden /> : null}
    </button>
  );
});

/* Every chip menu on this screen is `components/ui/Menu` — it started here and moved out unchanged
 * when the composer needed the same three behaviours (roving focus, Escape, return-focus-to-trigger).
 * The `Chiplet` trigger is still this screen's, because the four drawn skins are. */

/** §2.2's three, with the export's icons. Clicking one fills the composer. */
const QUICK_STARTS: readonly { icon: LucideIcon; label: string }[] = [
  { icon: Compass, label: "Explain this repo" },
  { icon: Bug, label: "Fix the failing tests" },
  { icon: ArrowUpCircle, label: "Upgrade dependencies" },
];

const noop = () => {};

export interface WorkingPageProps {
  /**
   * The accepted run, with the words that started it.
   *
   * The prompt travels with the id because submitting spends the draft — the composer is empty by
   * the time this fires — and §2.3's transcript opens with the user's own turn, which no frame on
   * the bus carries. `App` routes on this; the no-op default is the same shape Overview's four
   * callbacks use.
   */
  onRunStarted?: (runId: string, prompt: string) => void;
  onSubmit?: () => void;
  submitBlocked?: string | null;
  browserFiles?: boolean;
}

export function WorkingPage({ onRunStarted = noop, onSubmit, submitBlocked = null, browserFiles = false }: WorkingPageProps = {}) {
  const data = useWorkingPage();
  const branch = useEditorStatus().branch;
  const gate = runGate(data);
  const sendChord = sendShortcutLabel(useStringSetting(SEND_WITH_KEY));
  /* The composer owns its textarea; this is the handle the quick-start chips focus. */
  const box = useRef<HTMLTextAreaElement>(null);

  const send = () => {
    const sent = data.prompt;
    void submitWorkingPage().then((runId) => {
      if (runId !== null) onRunStarted(runId, sent);
    });
  };

  /* §5.3's "Send message with" and §6.1's degraded state are both the composer's now: `sendsOnKey`
   * decides the chord in one place for both boxes, and `blocked` below carries this screen's gate. */
  /* R1.4: a shared-session viewer reads and writes nothing. First in the `blocked` chain below, because
   * it is the one refusal the user cannot act on from this window. */
  const readOnly = currentViewerContext().readOnly;
  const worktreeIssue = data.mode !== "agent" ? "Worktrees are available in Agent mode." : data.isolationUnavailable;
  const showIsolation = data.isolate && !worktreeIssue;

  return (
    // `overflow-y-auto` with `my-auto` on the stack: centred while it fits, scrolled
    // when a grown composer plus a long attachment row stops fitting. `justify-center`
    // alone would clip the top of the stack instead of letting it scroll.
    <div className="flex h-full flex-col items-center overflow-y-auto px-4 lg:px-[56px]">
      <div className="my-auto flex w-full max-w-[820px] shrink-0 flex-col items-center gap-[16px] p-[34px_0px]">
        <div className="flex flex-row flex-wrap items-center justify-center gap-[9px]">
          <span className="font-ui text-[16px] text-text-2">New session in</span>
          <Chiplet
            variant="context"
            icon={Folder}
            menu={!browserFiles}
            disabled={browserFiles || readOnly}
            onClick={() => void chooseWorkspace()}
            title={browserFiles ? FIXED_BROWSER_WORKSPACE : "Choose the workspace folder this session works in"}
          >
            {workspaceLabel(data.workspaceRoot)}
          </Chiplet>
          <span className="font-ui text-[16px] text-text-2">with</span>
          <Menu
            label="Model"
            trigger={
              <Chiplet variant="context" icon={Sparkles} iconClass="text-accent" menu>
                {data.model?.label ?? "Select a model"}
              </Chiplet>
            }
          >
            {data.models.length === 0 ? (
              <p className="p-[6px_8px] font-ui text-[11.5px] leading-[1.5] text-text-3">
                No models registered yet. <button type="button" className="text-accent underline" onClick={(event) => openSettings("model-defaults", event.currentTarget)}>Open Model Defaults</button> to add one.
              </p>
            ) : (
              data.models.map((choice) => (
                <MenuItem
                  key={`${choice.provider}::${choice.model}`}
                  selected={
                    data.model?.provider === choice.provider && data.model.model === choice.model
                  }
                  onPick={() => {
                    patchWorkingPage({ model: choice, error: null });
                  }}
                >
                  {choice.label}
                </MenuItem>
              ))
            )}
          </Menu>
        </div>

        {/* §2.2's composer is `features/composer/Composer` — the same component §2.3's dock renders.
            Everything drawn here that is not a run *setting* lives there now: the box, the attachment
            chips, attach, mode, the `@`/`/` popovers, the prompt library, dictation and Send. The two
            things passed in are the two this screen owns — the effort chip, which depends on the model
            selected above, and the "Enter to send" legend the export draws in the bar. */}
        <Composer
          boxRef={box}
          variant="page"
          value={data.prompt}
          onChange={setWorkingPrompt}
          onSubmit={onSubmit ?? send}
          onAttach={(paths) => void attachFiles(paths)}
          browserFiles={browserFiles}
          readOnly={readOnly}
          attachments={data.attachments}
          onRemoveAttachment={removeAttachment}
          mode={data.mode}
          onModeChange={(mode: AgentMode) => {
            patchWorkingPage({ mode, error: null });
          }}
          approvals={data.approvals}
          workspaceRoot={data.workspaceRoot}
          sending={data.submitting}
          /* Two gates, and they are about different things: `runGate` is this screen's (a model that is
             not resident, a run already in flight) and the composer's own `checkSubmission` is about the
             draft. Passing the first as `blocked` keeps both, with the sentence the gate wrote. */
          blocked={
            readOnly
              ? "This window is watching a shared session — it cannot start a run."
              : gate.canStart
                ? submitBlocked
                : gate.message
          }
          ariaLabel="Describe what you want to build"
          placeholder="Describe what you want to build"
          sendTitle={`${sendChord} to send`}
          trailing={<span className="hidden shrink-0 font-ui text-[11px] text-text-3 sm:inline">{sendChord} to send</span>}
        >
          {effortEnabled(data) ? (
            <Menu
              label="Reasoning effort"
              trigger={
                <Chiplet variant="bar" icon={Gauge}>
                  {EFFORT_LABEL[data.effort]}
                </Chiplet>
              }
            >
              {EFFORT_CHOICES.map((effort) => (
                <MenuItem
                  key={effort}
                  selected={data.effort === effort}
                  onPick={() => {
                    patchWorkingPage({ effort });
                  }}
                >
                  {EFFORT_LABEL[effort]}
                </MenuItem>
              ))}
            </Menu>
          ) : null}
        </Composer>

        {data.draftSaveError ? (
          <div role="alert" className="flex items-center gap-2 text-[12px] text-warn">
            <span>{data.draftSaveError}</span>
            <button type="button" onClick={() => void saveWorkingDraft().catch(() => undefined)}>
              Retry draft save
            </button>
          </div>
        ) : null}

        <div className="flex w-full flex-row items-center gap-[14px]">
          <Menu
            label="Approvals"
            trigger={
              <Chiplet variant="option" icon={ShieldCheck} menu>
                {APPROVALS_LABEL[data.approvals]}
              </Chiplet>
            }
          >
            {APPROVAL_CHOICES.map((mode) => (
              <MenuItem
                key={mode}
                selected={data.approvals === mode}
                onPick={() => {
                  setApprovals(mode);
                }}
              >
                {APPROVALS_LABEL[mode]}
              </MenuItem>
            ))}
          </Menu>

          <div className="h-[1px] flex-1" />

          {/* A real checkbox, restyled: it is already tabbable, already toggles on
              Space, and already announces its checked state. The 14px accent box is
              `appearance-none` over that, not a div pretending. */}
          <label
            className="flex shrink-0 cursor-pointer flex-row items-center gap-[7px]"
            title={worktreeIssue ?? "Run in a separate Git worktree and review the changes"}
          >
            <span className="relative inline-flex h-[14px] w-[14px] items-center justify-center">
              <input
                type="checkbox"
                checked={showIsolation}
                disabled={!!worktreeIssue || readOnly}
                aria-describedby={worktreeIssue ? "new-worktree-help" : undefined}
                onChange={(event) => {
                  patchWorkingPage({ isolate: event.target.checked });
                }}
                className="absolute inset-0 h-full w-full cursor-pointer appearance-none rounded-[4px] border border-border-2 bg-bg-2 checked:border-accent checked:bg-accent disabled:cursor-default disabled:opacity-50 focus-visible:outline-accent"
              />
              {showIsolation ? (
                <Check
                  size={10}
                  strokeWidth={2.6}
                  className="pointer-events-none relative text-on-accent"
                  aria-hidden
                />
              ) : null}
            </span>
            <span className="font-ui text-[11.5px] text-text-2">New worktree</span>
          </label>

          {/* Live, from `git_status` — the same reading the status bar draws. `null` is
              "not a repo, or git could not be reached", which is not a branch name. */}
          <Chiplet variant="option" icon={GitBranch} mono disabled title="Current branch">
            {branch ?? "—"}
          </Chiplet>
        </div>
        {worktreeIssue && data.mode === "agent" ? <p id="new-worktree-help" className="w-full text-right text-[11px] text-text-3">{worktreeIssue}</p> : null}

        <div className="flex w-full flex-wrap items-center gap-[8px] pt-[18px]">
          <span className="shrink-0 font-ui text-[11.5px] text-text-3">Try</span>
          {QUICK_STARTS.map((start) => (
            <Chiplet
              key={start.label}
              variant="quick"
              icon={start.icon}
              onClick={() => {
                setWorkingPrompt(start.label);
                box.current?.focus();
              }}
            >
              {start.label}
            </Chiplet>
          ))}
        </div>

        {/* Both states are read back rather than assumed: a submit that the Gateway
            refused says why, and an accepted one names the run id, because §2.3 is not
            here to show the transcript yet and a silent success is indistinguishable
            from nothing happening. */}
        {data.error !== null ? (
          <p role="alert" className="w-full font-ui text-[11.5px] leading-[1.5] text-del">
            {data.error}
          </p>
        ) : null}
        {data.startedRunId !== null ? (
          <p role="status" className="w-full font-ui text-[11.5px] leading-[1.5] text-accent">
            Run {data.startedRunId} started.
          </p>
        ) : null}
      </div>
    </div>
  );
}
