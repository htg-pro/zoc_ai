/**
 * The Overlay_Editor — ui-rebuild UR5.1, UR5.2 (task 7.1).
 *
 * A peek: the file floats over whatever the user was already looking at, with its own title bar, an
 * expand control and a close control. Nothing behind it moves — that is the requirement, and it is
 * why the store's `peekFile` sets `peekPath` and deliberately leaves `activeFile` and `mainView`
 * alone (`lib/store.ts`).
 *
 * ## One Monaco stack
 *
 * This host mounts `MonacoView`, the editor the workbench already uses. UR5.2 forbids a second
 * editor instance, and the bytes are only half the reason: Monaco is the heaviest thing in the
 * bundle (`goToCommands` 1.4 MB, `views` 1.0 MB, `editor.api` 837 kB, plus a 1.7 MB extension-host
 * worker), but a second implementation would also give two sources of truth for one dirty buffer,
 * so a file open in both the dock and the overlay could be saved from either with different
 * contents. Sharing `MonacoView` makes that impossible by construction: the buffer is the
 * `openFiles` entry, keyed by path, and both surfaces write it through `updateFile`.
 * `src/__tests__/monaco-single-stack.test.ts` is what keeps it that way.
 *
 * ## Expand is `openFile`, not a second path
 *
 * Promoting a peek to a tab is the ordinary open, on a file that is already loaded — so the control
 * costs one call and cannot drift from what the Explorer does. Closing after it is what makes the
 * overlay stop covering the editor it just switched to.
 *
 * Focus containment, `Escape`, and returning focus to the invoker are Radix `Dialog` behaviour
 * (UR5.3, asserted by task 7.2 — with the restore itself fixed in `components/ui/dialog.tsx`, which
 * returned focus to a `DialogTrigger` this surface does not have).
 *
 * ## Closing a dirty peek notifies rather than confirms (UR5.4, task 7.3)
 *
 * Nothing is discarded: the buffer is the `openFiles` entry, so closing the overlay only stops
 * showing it, and the file keeps its edits and its dirty flag. That makes a "discard your changes?"
 * confirmation a lie — there is nothing to confirm. What *would* be silent is closing with no word
 * about where the edits went, because the tab strip holding them is behind whichever view the user
 * peeked from, and from chat it is not on screen at all. So a dismissal with unsaved edits says so,
 * and offers the one useful next step.
 */
import { Maximize2, X } from "lucide-react";

import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { toast } from "@/components/ui/toast";
import { useApp } from "@/lib/store";
import { MonacoView } from "./MonacoView";

/** The directory part of a path, as the design's title bar shows it (`session.ts` · `src/auth/`). */
function directoryOf(path: string): string {
  const cut = path.lastIndexOf("/");
  return cut <= 0 ? "" : path.slice(0, cut + 1);
}

export function OverlayEditor() {
  const peekPath = useApp((s) => s.peekPath);
  const file = useApp((s) => s.openFiles.find((f) => f.path === s.peekPath) ?? null);
  const closePeek = useApp((s) => s.closePeek);
  const openFile = useApp((s) => s.openFile);

  // `peekPath` set with no loaded buffer is not a state the store can produce — both branches of
  // `peekFile` load first — but rendering an empty overlay would be worse than rendering none.
  if (peekPath === null || file === null) return null;

  /** Dismissal — the X and `Escape`. Expand is not one: it puts the user on the file. */
  const dismiss = () => {
    if (file.dirty) {
      toast.warning("Unsaved changes kept", {
        description: `${file.name} is still open in the editor with your edits.`,
        action: { label: "Open", onClick: () => void openFile(file.path) },
      });
    }
    closePeek();
  };

  return (
    <Dialog
      open
      onOpenChange={(next) => {
        if (!next) dismiss();
      }}
    >
      <DialogContent
        hideClose
        data-zoc-overlay-editor={file.path}
        className="flex h-[min(80vh,720px)] w-[min(92vw,1100px)] max-w-none flex-col gap-0 overflow-hidden p-0"
        style={{
          backgroundColor: "var(--zoc-elev-1)",
          borderColor: "var(--zoc-border)",
          boxShadow: "var(--zoc-shadow-2)",
        }}
      >
        <div
          className="flex shrink-0 items-center gap-2 border-b px-3 py-2"
          style={{ borderColor: "var(--zoc-border)" }}
        >
          <DialogTitle
            className="min-w-0 shrink-0 truncate font-medium"
            style={{ color: "var(--zoc-text)", fontSize: "var(--zoc-text-meta)" }}
          >
            {file.name}
          </DialogTitle>
          {/*
            Sight-free callers get the one thing the visible bar conveys by position: which file this
            is, and that editing it is the same buffer as the tab. Radix warns on a described-by-less
            dialog, and the warning is right — "Button.tsx" alone does not say where it came from.
          */}
          <DialogDescription className="sr-only">
            Peek of {file.path}. Edits here are the same buffer as the editor tab.
          </DialogDescription>
          <span
            className="min-w-0 flex-1 truncate font-mono"
            data-zoc-overlay-dir=""
            style={{ color: "var(--zoc-text-muted)", fontSize: "var(--zoc-text-label)" }}
          >
            {directoryOf(file.path)}
          </span>
          {file.dirty ? (
            // The dot the tab strip uses, for the same reason: a peek can be edited, and task 7.3's
            // guard on close is only honest if the state it guards is visible beforehand.
            <span
              data-zoc-overlay-dirty=""
              aria-label="Unsaved changes"
              className="size-1.5 shrink-0 rounded-full"
              style={{ backgroundColor: "var(--zoc-agent-strong)" }}
            />
          ) : null}
          <button
            type="button"
            data-zoc-overlay-expand=""
            aria-label="Open in the editor"
            title="Open in the editor"
            onClick={() => {
              void openFile(file.path);
              closePeek();
            }}
            className="shrink-0 rounded-[var(--zoc-radius-chip)] p-1 hover:bg-[var(--zoc-elev-2)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[color:var(--zoc-agent-strong)]"
            style={{ color: "var(--zoc-text-muted)" }}
          >
            <Maximize2 className="size-3.5" />
          </button>
          <button
            type="button"
            data-zoc-overlay-close=""
            aria-label="Close peek"
            title="Close peek"
            onClick={dismiss}
            className="shrink-0 rounded-[var(--zoc-radius-chip)] p-1 hover:bg-[var(--zoc-elev-2)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[color:var(--zoc-agent-strong)]"
            style={{ color: "var(--zoc-text-muted)" }}
          >
            <X className="size-3.5" />
          </button>
        </div>
        <div className="min-h-0 flex-1">
          <MonacoView file={file} />
        </div>
      </DialogContent>
    </Dialog>
  );
}
