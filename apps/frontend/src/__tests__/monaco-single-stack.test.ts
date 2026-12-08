/**
 * One Monaco stack — ui-rebuild UR5.2 (task 7.1).
 *
 * UR5.2: "A second editor instance SHALL NOT be introduced, because the editor is already the
 * heaviest thing in the bundle and two instances would give two sources of truth for one dirty
 * buffer." `scripts/check_bundle.py` watches the bytes; this watches the imports, and the two catch
 * different defects. A second `@monaco-editor/react` mount adds *no* chunks — Vite reuses the ones
 * that exist — so the bundle gate would pass it. Meanwhile a static import of a chunk that used to
 * be dynamic moves megabytes into the entry chunk without adding an importer here.
 *
 * ## Why this grep is not the grep trap
 *
 * `registry-has-readers.test.ts` (task 6.6) showed that a scan for "does any source mention X"
 * cannot fail for the reasons you want: an orphan module nobody imports is a mention, so the guard
 * passes over dead code. This scan asserts the *opposite* direction — an **upper bound**, an exact
 * set of files allowed to reach for the editor. An orphan importer does not satisfy this guard; it
 * breaks it, which is the point. The two floor assertions at the end are what stop the set from
 * being empty: a walker that silently matched nothing, or an allowlist entry left behind by a
 * rename, would otherwise make "no unexpected importer" true for ever.
 */
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { describe, expect, it } from "vitest";

const SRC = resolve(process.cwd(), "src");

/**
 * The editor stack, as the specifiers a module would have to name to get one.
 *
 * `monaco-editor` is aliased to `@codingame/monaco-vscode-editor-api` in this workspace, so both
 * spellings reach the same code and both are listed.
 */
const MONACO_SPECIFIERS = [
  "@monaco-editor/react",
  "monaco-editor",
  "monaco-languageclient",
  "@codingame/monaco-vscode",
] as const;

/**
 * Every module allowed to import the editor stack, and why.
 *
 * A file joins this list only with a reason, because each entry is a place the bundle can grow.
 *
 * The rebuild deleted two of the five: `MonacoView.tsx`, the mount itself, and `InlineEditOverlay.tsx`,
 * the ⌘K diff editor over it. What is left is the headless half — the LSP bootstrap, the language-client
 * adapter and the transcript's colorizer — which is why the "mounts the peek" test that used to sit here
 * is gone rather than adjusted: it asserted that `OverlayEditor.tsx` hosts `MonacoView` instead of
 * growing its own editor, and neither file exists to assert anything about. It comes back with the
 * rebuilt editor screen (02-main-screens.md), and the upper bound below is what holds the requirement
 * in the meantime — a new mount cannot appear without failing the set.
 */
const ALLOWED = [
  // The single mounted workbench, sharing the initialized namespace and per-document models.
  "features/editor/document-buffers/MonacoWorkbench.tsx",
  // The LSP bootstrap: `@codingame/monaco-vscode-api` services, initialised before the first editor.
  "features/editor/lsp/monaco-services.ts",
  // The language-client adapter, which loads `monaco-languageclient` dynamically behind a factory.
  "features/editor/lsp/lsp-client.ts",
  // Transcript code blocks borrow `monaco.editor.colorize` rather than shipping a second grammar
  // set beside Monaco's (zoc-agent-chat-rebuild R18.x; the import is dynamic).
  "features/chat/markdown/highlight.ts",
] as const;

function sourceFiles(dir: string, found: string[] = []): string[] {
  for (const entry of readdirSync(dir)) {
    const path = join(dir, entry);
    if (statSync(path).isDirectory()) {
      // Tests and stories mock the editor by name; they ship in no bundle.
      if (entry === "__tests__" || entry === "__snapshots__") continue;
      sourceFiles(path, found);
    } else if (/\.tsx?$/u.test(entry) && !/\.(test|stories)\.tsx?$/u.test(entry)) {
      found.push(path);
    }
  }
  return found;
}

/** Modules whose *code* names one of the specifiers in an import position. */
function importersOfMonaco(): string[] {
  const importers: string[] = [];
  for (const path of sourceFiles(SRC)) {
    // Comments stripped first: three of the allowed files discuss Monaco in prose, and this file
    // would otherwise match itself into every future scan.
    const code = readFileSync(path, "utf8")
      .replace(/\/\*[\s\S]*?\*\//gu, "")
      .replace(/^\s*\/\/.*$/gmu, "");
    const quoted = MONACO_SPECIFIERS.some((specifier) =>
      new RegExp(`(from|import)\\s*\\(?\\s*["'']${specifier.replace(".", "\\.")}`, "u").test(code),
    );
    if (quoted) importers.push(relative(SRC, path).split("\\").join("/"));
  }
  return importers.sort();
}

describe("the editor is mounted once (UR5.2)", () => {
  it("lets no module outside the named set reach for the Monaco stack", () => {
    expect(importersOfMonaco()).toEqual([...ALLOWED].sort());
  });

  it("scans a tree it can actually see", () => {
    // The floor. A walker that matched nothing would make the assertion above vacuous. Set below the
    // real count (168 after the rebuild deleted the old surfaces) so it fires on a broken walker
    // rather than on every deletion.
    expect(sourceFiles(SRC).length).toBeGreaterThan(120);
    expect(importersOfMonaco().length).toBeGreaterThan(0);
  });

  it("keeps every allowed path on disk, so a rename cannot empty the list", () => {
    for (const file of ALLOWED) {
      expect(statSync(join(SRC, file)).isFile(), file).toBe(true);
    }
  });
});
