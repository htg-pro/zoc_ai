/**
 * The glossary as a guard rather than a review — ui-rebuild UR6.9 (task 8.6).
 *
 * "A workspace is not a project three screens later" has no compiler either, and it drifts the same
 * way the brand did: one surface is written months after another, by someone reading the transport's
 * function names rather than the screen beside it. It has already caught four violations — two in a
 * section written minutes earlier, and two in modules that survived the rebuild, one of which used
 * both words for the same thing inside a single sentence ("No workspace is open. Open a project
 * folder…").
 *
 * ## Scope
 *
 * Every rebuilt `.tsx` surface, discovered by glob, plus the short `EXTRA_COPY` list of `.ts` modules
 * that hold user-readable strings. The previous version hand-listed nine, eight and six files per rule
 * and every one of them is now deleted — the drift a static list always has, in the direction that
 * takes the suite red rather than the direction that lets a violation through.
 *
 * `.ts` is not globbed wholesale, and that is a deliberate limit rather than an oversight: `lib/` still
 * holds ~40 legacy modules awaiting rewrite (`store.ts` alone has ten "project" strings), and turning
 * those red today would be a failing suite about code that is scheduled for deletion. They join
 * `EXTRA_COPY` as they are rebuilt.
 *
 * Only user-facing text is read: quoted strings and JSX prose, with comments stripped first. Wire
 * names are deliberately out of scope — `lib/plugins.ts`, `getProjectRules` and `data-zoc-plugin` are
 * read by nobody but us, and renaming them would be a large diff that changes nothing on screen.
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

import { surfaceFiles } from "./surfaces";

/**
 * Copy-bearing `.ts` modules the rules govern alongside the surfaces.
 *
 * The first two are here because the probe that retargeted this test found a live violation in each.
 * A module earns a place by holding a string a user reads, not by being adjacent to one that does —
 * which is why `settingsNav.ts` joined them: it holds all 21 labels of the settings rail, and the rail
 * is the one surface in the app that has to say "Extensions" where the export says the other word.
 */
const EXTRA_COPY: readonly string[] = [
  "src/lib/errors.ts",
  "src/lib/terminal-cwd.ts",
  "src/features/settings/settingsNav.ts",
];

interface VocabularyRule {
  /** The word the user should never read on these surfaces. Whole word, case-insensitive. */
  readonly banned: RegExp;
  /** The glossary's word for the same concept. */
  readonly use: string;
  /** Why the drift matters, so a future reader can disagree with the rule rather than delete it. */
  readonly why: string;
  /** Files this rule does not govern, each with the reason the word is right there. */
  readonly except?: Readonly<Record<string, string>>;
}

const RULES: readonly VocabularyRule[] = [
  {
    banned: /\bprojects?\b/iu,
    use: "workspace",
    why:
      "The wizard asks the user to choose a workspace, the status bar names the workspace root, and " +
      "the submission gate refuses a write without one. A surface that calls the same thing a " +
      "project is asking about something the user has never been offered.",
  },
  {
    banned: /\bplugins?\b/iu,
    use: "extension",
    why:
      "The nav entry, the section heading and the palette command all say Extensions. The copy " +
      "inside the section said plugin five times, and the palette filed contributed commands under " +
      "a 'Plugin' category, so the same object had two names one click apart.",
  },
  {
    banned: /\b(?:conversations?|threads?)\b/iu,
    use: "session",
    why:
      "R35.5 already required this of the sessions surface: what is stored and listed is a Session. " +
      "Conversation belongs to Conversation_Mode, which is a different concept — a mode for one " +
      "turn, not a record of many.",
    except: {
      // Conversation_Mode's own vocabulary, and a compaction notice about the running exchange rather
      // than about a stored record. Both are the concept the word actually names.
      "src/lib/errors.ts":
        "compaction copy is about the in-flight exchange, which is a conversation and not a Session",
      "src/features/onboarding/RuntimeStep.tsx":
        "\"CPU threads\" is llama-server's --threads, a count of hardware lanes and not a stored Session",
      "src/features/settings/pages/AdvancedPage.tsx":
        "the same --threads row as the wizard's, on the page 05 §5.14 says shares its store slice",
    },
  },
];

/** Every file a rule governs unless it names an exception. */
function governedFiles(rule: VocabularyRule): readonly string[] {
  const except = rule.except ?? {};
  return [...surfaceFiles(), ...EXTRA_COPY].filter((file) => !(file in except));
}

function source(file: string): string {
  return readFileSync(resolve(process.cwd(), file), "utf8");
}

/** Lines with `//` and `/* … *\/` comment bodies removed, so prose about the rule cannot fail it. */
function codeLines(text: string): { line: string; number: number }[] {
  // Each block comment collapses to the newlines it spanned rather than to nothing, so an offender's
  // reported line number is the one the editor shows. `brand-literals.test.ts` drops them and
  // reports a line short of the violation for every file with a header comment.
  const withoutBlocks = text.replace(/\/\*[\s\S]*?\*\//gu, (block) =>
    "\n".repeat((block.match(/\n/gu) ?? []).length),
  );
  return withoutBlocks
    .split("\n")
    .map((line, index) => ({ line: line.replace(/\/\/.*$/u, ""), number: index + 1 }))
    .filter((entry) => entry.line.trim().length > 0);
}

/** A module path, an icon name, a test hook — a string the user never reads. */
const NOT_COPY = /^[@./]|^[a-z0-9]+([.:_-][a-z0-9]+)+$|\.(json|ts|tsx|css)$/u;
/** A Tailwind class list, which carries no prose. */
const CLASSES =
  /(?:^|\s)(?:flex|grid|hidden|absolute|relative|truncate|space-|text-|bg-|border|rounded|[hwpmg][xy]?-)/u;

/**
 * The strings and the JSX prose a user can actually read on this surface.
 *
 * The prose filter is deliberately conservative: a residue containing `=`, `{`, `}` or `;` is code
 * that happened to survive tag-stripping (`{plugins.length === 0 ? (`), not a sentence. It costs the
 * guard a sentence written inside a JSX expression, which is the trade that keeps it from failing on
 * every render branch in the file.
 */
function userFacingText(file: string): { text: string; number: number }[] {
  const found: { text: string; number: number }[] = [];
  for (const { line, number } of codeLines(source(file))) {
    if (/^\s*import\b/u.test(line) || /\bfrom\s+"/u.test(line)) continue;
    // A search alias is discovery, not vocabulary: someone who types the word we stopped using
    // should still find the surface. `aliases: ["plugins", "extensions"]` is correct as written.
    if (/\baliases:/u.test(line)) continue;
    for (const match of line.matchAll(/"([^"\\\n]*)"/gu)) {
      const value = match[1];
      if (value === undefined || !/[A-Za-z]{2}/u.test(value)) continue;
      if (NOT_COPY.test(value) || CLASSES.test(value)) continue;
      found.push({ text: value, number });
    }
    const prose = line
      .replace(/<[^>]*>/gu, " ")
      .replace(/"[^"\n]*"/gu, " ")
      .trim();
    if (/[={};]/u.test(prose)) continue;
    if (/[A-Za-z]{2,}\s+[A-Za-z]/u.test(prose)) found.push({ text: prose, number });
  }
  return found;
}

describe("one word per concept, on every surface that names it (UR6.9)", () => {
  for (const rule of RULES) {
    it(`says "${rule.use}" and never ${String(rule.banned)}`, () => {
      const offenders: string[] = [];
      for (const file of governedFiles(rule)) {
        for (const { text, number } of userFacingText(file)) {
          if (rule.banned.test(text)) {
            offenders.push(`${file}:${String(number)} — "${text}" (use "${rule.use}")`);
          }
        }
      }
      expect(offenders, rule.why).toEqual([]);
    });
  }

  it("governs a real set of files", () => {
    // A glob that matches nothing satisfies every rule above. This is the only way the retargeted
    // version can fail silently, so the count is asserted rather than assumed.
    for (const rule of RULES) {
      expect(governedFiles(rule).length, String(rule.banned)).toBeGreaterThan(10);
    }
  });

  it("names a reason for every exception", () => {
    // An exception with no reason is an unexplained hole, and the next reader cannot tell a considered
    // one from a convenient one.
    for (const rule of RULES) {
      for (const [file, reason] of Object.entries(rule.except ?? {})) {
        expect(reason.length, `${file} is exempted without a reason`).toBeGreaterThan(20);
        expect(source(file).length, `${file} is exempted but does not exist`).toBeGreaterThan(200);
      }
    }
  });

  it("reads the copy and not the wire names", () => {
    // The guard's own seam. `getProjectRules` is the transport's name for the rules call and must
    // not fail the workspace rule; the sentence beside it must. Without this, tightening the
    // extractor into something that matches identifiers would look like a stricter guard rather
    // than a broken one.
    const lines = [
      "      const result = await client.getProjectRules(sessionId);",
      "            Resume any past conversation. Pinned sessions stay at the top.",
    ].join("\n");
    const readable = codeLines(lines).flatMap(({ line, number }) => {
      const prose = line.replace(/<[^>]*>/gu, " ").trim();
      return /[={};]/u.test(prose) ? [] : [{ text: prose, number }];
    });
    expect(readable.map((entry) => entry.text)).toEqual([
      "Resume any past conversation. Pinned sessions stay at the top.",
    ]);
    expect(readable.some((entry) => /\bconversations?\b/iu.test(entry.text))).toBe(true);
  });
});
