import * as Popover from "@radix-ui/react-popover";
import { CircleX, Cpu, GitBranch, Plug, TriangleAlert } from "lucide-react";
import { forwardRef, useEffect, useRef, useState } from "react";

import { Menu, MenuItem, MenuNote, Meter, Tooltip, gpuTempTone, memoryTone } from "@/components/ui";
import { basename } from "@/lib/paths";
import { languageLabel } from "@/lib/status-bar";
import { gitBranches, gitCheckout, type GitBranchInfo } from "@/lib/tauri-bridge";
import { patchWorkingPage, useWorkingPage } from "@/screens/working-page-store";
import { useCurrentFile } from "@/shell/open-file";
import { problemCounts, useProblems } from "@/shell/problems-store";
import { cn } from "@/lib/utils";
import { openSettings, type SettingsPageId } from "@/features/settings/settingsNav";
import { ConnectionsPanel } from "@/shell/ConnectionsPanel";
import { ResourcePanel } from "@/shell/ResourcePanel";
import { useLayout } from "@/shell/layout";
import {
  serverCount,
  speak,
  useConnections,
  refreshConnections,
  useEditorStatus,
  useGpuFraction,
  useGpuTemp,
  useGpuText,
  useModelText,
  useRamFraction,
  useRamText,
  useVramFraction,
  useVramText,
} from "@/shell/runtime";

/* StatusBar — 01-shell.md §1.2, eleven items in a 26px strip.
 *
 * ## There is no HTML export for this surface
 *
 * `grep -c 'Status\s*Bar' *.html` is 0 across all four export files: the 23 drawn
 * frames are 1000px of titlebar + body with no bar at all. It exists only in
 * `png/38-status-bar-resource-panels.png` and in §1.2's prose, so unlike every
 * other shell surface this one is built from the brief, with the PNG as the check.
 *
 * Pixel-verified against that PNG: bar body `#16181C` (bg-2), 26px tall, one 1px
 * top border, and both popovers share a bottom edge 8px above that border with a
 * 10px horizontal window inset.
 *
 * ## Why the items are five components and not one
 *
 * §1.2: "never re-render the whole bar per sample: each Meter subscribes to its
 * own selector". That only pays off if the subscription is *below* the bar — a
 * `useVramFraction()` called in `StatusBar` re-renders StatusBar and therefore all
 * eleven items. So the bar shell subscribes to nothing but `useLayout`, and
 * `RamItem` / `VramItem` / `GpuItem` / `EditorItems` / `ConnectionItems` each own
 * their own selectors. A steady reading at 1Hz costs zero renders anywhere.
 */

/** Shared by both popovers. §1.2 is explicit that these carry **no drop shadow** —
 *  the 1px border-2 against bg-1 is the whole separation. */
const PANEL =
  "z-50 flex flex-col overflow-hidden rounded-[11px] border border-border-2 bg-bg-1 data-[state=open]:animate-in data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=open]:fade-in-0 data-[state=open]:zoom-in-95";

/**
 * Which settings page owns a connection row.
 *
 * Keyed by the group `shell/connections.ts` put the row in, because that is the only thing that
 * distinguishes "the engine" from "a provider" from "an MCP server" — the row ids themselves are a provider
 * id or a server name and could collide.
 */
const SETTINGS_FOR_GROUP: Readonly<Record<string, SettingsPageId>> = {
  runtime: "runtime",
  providers: "model-defaults",
  mcp: "mcp-servers",
};

export function StatusBar() {
  const popover = useLayout((s) => s.popover);
  const setPopover = useLayout((s) => s.setPopover);
  const openResources = () => setPopover("resources");
  const openConnections = () => setPopover("connections");
  const close = (open: boolean) => {
    if (!open) setPopover(null);
  };
  const resourcesFocus = useOpenerFocus();
  const connectionsFocus = useOpenerFocus();

  return (
    <footer
      // Not `role="status"`: an aria-live region announcing every sample would
      // interrupt the transcript once a second. The items are queryable controls.
      aria-label="Status"
      className="relative box-border flex h-statusbar w-full shrink-0 flex-row items-center gap-3 border-t border-border bg-bg-2 px-[10px]"
    >
      <RamItem onOpen={openResources} capture={resourcesFocus.capture} />
      <VramItem onOpen={openResources} capture={resourcesFocus.capture} />
      <GpuItem onOpen={openResources} capture={resourcesFocus.capture} />
      <Divider />
      <ModelItem />

      <div className="flex-1" />

      <EditorItems />
      <Divider />
      <ConnectionItems onOpen={openConnections} capture={connectionsFocus.capture} />

      {/* The two panels are anchored to zero-width spans pinned to the bar's inner
          edges rather than to whichever item was clicked: three different meters
          open the resource panel and all three must place it identically, at the
          10px window inset §1.2 specifies. `side="top"` measures from the anchor's
          top, which is the bar's top, so `sideOffset` is the measured 8px gap. */}
      <Popover.Root open={popover === "resources"} onOpenChange={close}>
        <Popover.Anchor className="pointer-events-none absolute inset-y-0 left-[10px] w-0" />
        <Popover.Portal>
          <Popover.Content
            aria-label="System resources"
            side="top"
            align="start"
            sideOffset={8}
            collisionPadding={10}
            onCloseAutoFocus={resourcesFocus.restore}
            className={cn(PANEL, "h-[349px] w-[328px]")}
          >
            <ResourcePanel onClose={() => setPopover(null)} />
          </Popover.Content>
        </Popover.Portal>
      </Popover.Root>

      <Popover.Root open={popover === "connections"} onOpenChange={close}>
        <Popover.Anchor className="pointer-events-none absolute inset-y-0 right-[10px] w-0" />
        <Popover.Portal>
          <Popover.Content
            aria-label="Connections"
            side="top"
            align="end"
            sideOffset={8}
            collisionPadding={10}
            onCloseAutoFocus={connectionsFocus.restore}
            className={cn(PANEL, "h-[382px] w-[328px]")}
          >
            {/* Both callbacks were unwired: a Retry that did nothing and a row that opened nothing. Retry
                re-reads all three groups (`refreshConnections`), and a row deep-links to the settings page
                that owns it — which is exactly what §1.2 asks for, "healthy → open that provider/server's
                settings page". */}
            <ConnectionsPanel
              onClose={() => {
                setPopover(null);
              }}
              onRetry={() => {
                void refreshConnections();
              }}
              onOpenSettings={(_row, groupId) => {
                setPopover(null);
                openSettings(SETTINGS_FOR_GROUP[groupId] ?? "runtime");
              }}
            />
          </Popover.Content>
        </Popover.Portal>
      </Popover.Root>
    </footer>
  );
}

/**
 * §1.2: "focus returns to the meter that opened it."
 *
 * Radix restores focus to a *trigger*, and these panels have no trigger — three
 * separate meters open the resource panel, so the anchor is a pinned span and the
 * openers are ordinary buttons. Without this the panel closes to `document.body`
 * and a keyboard user is dropped at the top of the page.
 */
function useOpenerFocus() {
  const opener = useRef<HTMLElement | null>(null);
  return {
    /** Called on click, by which point the browser has already focused the button. */
    capture: () => {
      opener.current = document.activeElement as HTMLElement | null;
    },
    restore: (event: Event) => {
      const el = opener.current;
      // `isConnected` guards the case where the click that opened the panel also
      // unmounted its opener — a terminal toggle, say. Then let Radix decide.
      if (el?.isConnected) {
        event.preventDefault();
        el.focus();
      }
    },
  };
}

/** 1×12 in border-2. Two of them: before the model item and before the servers item. */
function Divider() {
  return <span aria-hidden className="h-3 w-px shrink-0 bg-border-2" />;
}

/* Items 1–3. Each is its own component so its selector's subscription sits below
 * the bar — see the file header.
 *
 * Each also resolves its own tone and hands it down, rather than letting `Meter`
 * fall back to its internal default: §1.2 escalates the *reading* alongside the
 * fill, and a fill that knew its tone privately left the text at text-2 at 96%. */

function RamItem({ onOpen, capture }: OpenerProps) {
  const fraction = useRamFraction();
  const text = useRamText();
  return (
    <MeterItem
      label="RAM"
      kind="ram"
      fraction={fraction}
      text={text}
      tone={fraction === null ? undefined : memoryTone(fraction)}
      onOpen={onOpen}
      capture={capture}
    />
  );
}

function VramItem({ onOpen, capture }: OpenerProps) {
  const fraction = useVramFraction();
  const text = useVramText();
  return (
    <MeterItem
      label="VRAM"
      kind="vram"
      fraction={fraction}
      text={text}
      tone={fraction === null ? undefined : memoryTone(fraction)}
      onOpen={onOpen}
      capture={capture}
    />
  );
}

function GpuItem({ onOpen, capture }: OpenerProps) {
  const fraction = useGpuFraction();
  const text = useGpuText();
  const temp = useGpuTemp();
  return (
    <MeterItem
      label="GPU"
      kind="gpu"
      fraction={fraction}
      text={text}
      // The fill shows utilisation but the escalation comes from temperature:
      // §1.2 gives GPU no fill thresholds and "GPU temp ≥80 → warn, ≥90 → del".
      // A GPU pinned at 99% is a working GPU; a GPU at 91°C is throttling.
      tone={temp === null ? undefined : gpuTempTone(temp)}
      onOpen={onOpen}
      capture={capture}
    />
  );
}

interface OpenerProps {
  onOpen: () => void;
  capture: () => void;
}

function MeterItem({
  label,
  kind,
  fraction,
  text,
  tone,
  onOpen,
  capture,
}: OpenerProps & {
  label: string;
  kind: "ram" | "vram" | "gpu";
  fraction: number | null;
  text: string | null;
  tone?: "base" | "warn" | "critical";
}) {
  // No reading is not a zero reading: an empty track beside "0.0 / 0 GB" reads as
  // a machine with no memory. The em dash says "not measured".
  const missing = fraction === null || text === null;
  return (
    <BarItem
      tip={`${label} usage · open system resources`}
      label={missing ? `${label} unavailable` : `${label} ${speak(text)} used`}
      onClick={() => {
        capture();
        onOpen();
      }}
    >
      {/* §1.2 specifies weight 600 and 0.5px tracking, which is the Inter caption
          idiom used for every other uppercase label in the design. The PNG's 10px
          glyphs are too small to distinguish the two faces. */}
      <span className="whitespace-nowrap font-ui text-[10px] font-semibold uppercase tracking-[0.5px] text-text-3">
        {label}
      </span>
      <Meter value={fraction ?? 0} kind={kind} tone={tone} />
      <span
        className={cn(
          "whitespace-nowrap font-mono text-[10.5px]",
          tone === "critical" ? "text-del" : tone === "warn" ? "text-warn" : "text-text-2",
        )}
      >
        {text ?? "—"}
      </span>
    </BarItem>
  );
}

/** Item 5. `cpu` 12px accent; with no model loaded both glyph and label drop to text-3. */
/**
 * The model item — the resident model, and the picker §1.2 asks for.
 *
 * The reading and the menu are two different facts and the item now carries both: `useModelText` is
 * what the supervisor has loaded *now*, and the menu chooses what the **next run** uses
 * (`working-page-store.model`, which is what `runRequestFor` reads). A run already going keeps the model
 * it was started with — the Gateway froze it — so this cannot retarget anything mid-flight.
 */
function ModelItem() {
  const text = useModelText();
  const page = useWorkingPage();
  const item = (
    <BarItem
      menu
      tip={
        text
          ? `Loaded: ${text}. Pick the model the next run uses.`
          : "No model loaded. Pick one for the next run."
      }
      label={text ? `Model ${text}` : "No model loaded"}
    >
      <Cpu
        size={12}
        strokeWidth={1.9}
        className={text ? "text-accent" : "text-text-3"}
        aria-hidden
      />
      <span
        className={cn(
          "whitespace-nowrap font-mono text-[11px]",
          text ? "text-text-2" : "text-text-3",
        )}
      >
        {text ?? "No model"}
      </span>
    </BarItem>
  );

  return (
    <Menu label="Model for the next run" trigger={item}>
      {page.models.length === 0 ? (
        <p className="p-[6px_8px] font-ui text-[11.5px] leading-[1.5] text-text-3">
          No models registered. Add a local GGUF or a provider key in Settings → Models.
        </p>
      ) : (
        page.models.map((choice) => (
          <MenuItem
            key={`${choice.provider}::${choice.model}`}
            selected={
              page.model?.provider === choice.provider && page.model.model === choice.model
            }
            onPick={() => {
              patchWorkingPage({ model: choice, error: null });
            }}
          >
            {choice.label}
          </MenuItem>
        ))
      )}
      <MenuNote>The next run uses this. A run already going keeps the model it started with.</MenuNote>
    </Menu>
  );
}

/** Items 7–9. One subscription for all four, because they change together. */
function EditorItems() {
  const { branch, encoding, language } = useEditorStatus();
  /* Real diagnostics, from a check that actually ran. This pair was a fixture (`problems: 2, errors: 0`)
   * seeded into `EditorStatus`, which is why the bar claimed two problems on a machine that had never run
   * a checker. Zero until a check runs is the honest starting point, and the Problems view is where one
   * is started. */
  const { problems, errors } = problemCounts(useProblems());
  const rightPanelOpen = useLayout((s) => s.rightPanelOpen);
  const toggleRightPanel = useLayout((s) => s.toggleRightPanel);
  const setRightPanelTab = useLayout((s) => s.setRightPanelTab);
  const openFile = useCurrentFile();

  /* §1.2 sends these to "the terminal dock's Output tab", which was the only place a checker's output
   * landed. There is a Problems view now — the same diagnostics, grouped by file, with a jump to each
   * line — so the count goes there instead, opening the panel if it is closed. */
  const showProblems = () => {
    if (!rightPanelOpen) toggleRightPanel();
    setRightPanelTab("problems");
  };

  return (
    <>
      {/* Tighter than the bar's 12px: two counts of the same thing read as one item. */}
      <div className="flex shrink-0 flex-row items-center gap-[2px]">
        <Count
          icon={TriangleAlert}
          n={problems}
          tone="text-warn"
          noun="problem"
          onClick={showProblems}
        />
        {/* PNG 38 draws a bare "0" here with no `circle-x`, while rendering every
            other glyph in the same strip. Following §1.2's "Errors `circle-x`
            12px del" instead: an unlabelled digit next to a warning count is
            unreadable, and the PNG's omission looks like a dropped glyph. */}
        <Count icon={CircleX} n={errors} tone="text-del" noun="error" onClick={showProblems} />
      </div>
      {branch ? <BranchItem branch={branch} /> : null}
      {/* §1.2 item 9 hides encoding and language together — they are both editor
          context, and one without the other is noise. The language is the open file's, through
          `languageLabel` (extension → label), so it is a fact about what the viewer has open rather than
          a constant; with nothing open there is no editor context and both items are absent. */}
      {encoding && openFile !== null ? (
        <>
          <BarItem tip="File encoding" label={`Encoding ${encoding}`}>
            <span className="whitespace-nowrap font-mono text-[11px] text-text-3">{encoding}</span>
          </BarItem>
          <BarItem tip="Language mode" label={`Language ${languageOf(openFile, language)}`}>
            <span className="whitespace-nowrap font-mono text-[11px] text-text-3">
              {languageOf(openFile, language)}
            </span>
          </BarItem>
        </>
      ) : null}
    </>
  );
}

/** §1.2: "count 0 renders text-3 not the tone" — zero is not an alarm. */
function Count({
  icon: Icon,
  n,
  tone,
  noun,
  onClick,
}: {
  icon: typeof TriangleAlert;
  n: number;
  tone: string;
  noun: string;
  onClick: () => void;
}) {
  const colour = n === 0 ? "text-text-3" : tone;
  return (
    <BarItem
      tip={`${noun[0].toUpperCase()}${noun.slice(1)}s · show in Output`}
      label={`${n} ${noun}${n === 1 ? "" : "s"}`}
      onClick={onClick}
    >
      <Icon size={12} strokeWidth={1.9} className={colour} aria-hidden />
      <span className={cn("whitespace-nowrap font-mono text-[11px]", colour)}>{n}</span>
    </BarItem>
  );
}

/** Items 10–11. Both open the same panel, so they share one subscription. */
function ConnectionItems({ onOpen, capture }: OpenerProps) {
  const connections = useConnections();
  const servers = serverCount(connections);
  const state = CONNECTION[connections.state];
  const open = () => {
    capture();
    onOpen();
  };
  return (
    <>
      <BarItem
        tip="MCP servers · open connections"
        label={`${servers} MCP server${servers === 1 ? "" : "s"}`}
        onClick={open}
      >
        <Plug size={12} strokeWidth={1.9} className="text-text-3" aria-hidden />
        <span className="whitespace-nowrap font-mono text-[11px] text-text-2">
          {servers} server{servers === 1 ? "" : "s"}
        </span>
      </BarItem>
      <BarItem tip="Connection status" label={`Connection: ${state.text}`} onClick={open}>
        {/* `animate-pulse` while reconnecting, and nothing else moves. The global
            reduce-motion rule in theme.css flattens it to one 1ms pass, which ends
            on the 100% keyframe — a solid dot, which is §1.2's "the connection dot
            does not pulse". No dedicated opt-out needed. */}
        <span
          aria-hidden
          className={cn(
            "size-[6px] shrink-0 rounded-full",
            state.dot,
            state.pulse && "animate-pulse",
          )}
        />
        <span className="whitespace-nowrap font-mono text-[11px] text-text-1">{state.text}</span>
      </BarItem>
    </>
  );
}

/**
 * The branch item — §1.2's git menu.
 *
 * Reads `git_branches` when the menu opens rather than on a timer: a branch list changes when the user
 * changes it, and the bar already samples enough at 1Hz.
 *
 * A checkout that git refuses (uncommitted changes in the way, most often) leaves its reason in the
 * menu. That is the whole reason this is not a bare list: `git_checkout` failing silently would look
 * like a control that does nothing, which is what this pass exists to remove.
 */
function BranchItem({ branch }: { branch: string }) {
  const [open, setOpen] = useState(false);
  const [branches, setBranches] = useState<readonly GitBranchInfo[]>([]);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    void gitBranches()
      .then((rows) => {
        if (!cancelled) setBranches(rows);
      })
      .catch(() => {
        if (!cancelled) setBranches([]);
      });
    return () => {
      cancelled = true;
    };
  }, [open]);

  return (
    <Menu
      label="Switch branch"
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (!next) setError(null);
      }}
      trigger={
        <BarItem menu tip="Current branch — switch to another" label={`Branch ${branch}`}>
          <GitBranch size={12} strokeWidth={1.9} className="text-text-3" aria-hidden />
          <span className="whitespace-nowrap font-mono text-[11px] text-text-2">{branch}</span>
        </BarItem>
      }
    >
      {branches.length === 0 ? (
        <p className="p-[6px_8px] font-ui text-[11.5px] leading-[1.5] text-text-3">
          No other branches, or git could not be reached.
        </p>
      ) : (
        branches.map((row) => (
          <MenuItem
            key={row.name}
            selected={row.current}
            onPick={() => {
              if (row.current) return;
              setError(null);
              void gitCheckout(row.name).catch((cause: unknown) => {
                setError(cause instanceof Error ? cause.message : String(cause));
              });
            }}
          >
            {row.name}
          </MenuItem>
        ))
      )}
      {error === null ? null : <MenuNote>{error}</MenuNote>}
    </Menu>
  );
}

/**
 * The open file's language, by extension.
 *
 * `languageLabel` is `lib/status-bar.ts`'s — the same table the old shell's breadcrumb used. A published
 * language id from the feed wins when there is one; otherwise the extension decides, which is all a
 * read-only viewer knows.
 */
function languageOf(path: string | null, published: string | null): string {
  if (path === null) return published ?? "—";
  return languageLabel({ language: published ?? undefined, name: basename(path) });
}

const CONNECTION = {
  connected: { dot: "bg-add", text: "Connected", pulse: false },
  reconnecting: { dot: "bg-warn", text: "Reconnecting…", pulse: true },
  offline: { dot: "bg-del", text: "Offline", pulse: false },
} as const;

/**
 * One item's frame. §1.2: "Every item is a real button, 22px min hit height,
 * `aria-label` spelling out the value, tooltip on hover after 400ms."
 *
 * An item is a button when something happens on press — a handler, or `menu` for a popover trigger —
 * and a labelled group otherwise. §1.2 sends the model to a picker and the branch to a git menu, and
 * both exist now; encoding and language stay groups, because there is no per-file editor state in this
 * app to change and a button that does nothing is worse for a keyboard user than plain text.
 *
 * `forwardRef` and the props spread are what let this be a Radix trigger: the popper needs the ref to
 * anchor, and `aria-expanded`/`data-state` to announce itself.
 */
const BarItem = forwardRef<
  HTMLButtonElement,
  React.ButtonHTMLAttributes<HTMLButtonElement> & {
    tip: string;
    label: string;
    /** Renders as a button because a popover opens from it. */
    menu?: boolean;
    children: React.ReactNode;
  }
>(function BarItem({ tip, label, menu = false, onClick, children, ...rest }, ref) {
  const shape = "flex h-[22px] shrink-0 flex-row items-center gap-[6px] rounded-chip px-[5px]";
  return (
    <Tooltip content={tip}>
      {onClick || menu ? (
        <button
          ref={ref}
          type="button"
          aria-label={label}
          onClick={onClick}
          {...rest}
          className={cn(shape, "transition-colors duration-fast ease-out hover:bg-bg-3")}
        >
          {children}
        </button>
      ) : (
        <span role="group" aria-label={label} className={shape}>
          {children}
        </span>
      )}
    </Tooltip>
  );
});
