/**
 * The glossary as a guard rather than a review — ui-rebuild UR6.9 (task 8.6).
 *
 * "A workspace is not a project three screens later" has no compiler either, and it drifts the same
 * way the brand did: one surface is written months after another, by someone reading the transport's
 * function names rather than the screen beside it. `brand-literals.test.ts` is the argument for this
 * being a test — it caught two violations in a section written minutes earlier.
 *
 * Scope is per rule, not one global word list, because the same word can be right on one surface and
 * wrong on the next: "conversation" is legitimate in Conversation_Mode's own control and wrong on the
 * sessions surface, where the thing being listed is a stored Session. A rule therefore carries the
 * files it governs, and widening a rule is a decision someone writes down here.
 *
 * Only user-facing text is read: quoted strings and JSX prose, with comments stripped first. Wire
 * names are deliberately out of scope — `lib/plugins.ts`, `getProjectRules` and `data-zoc-plugin`
 * are read by nobody but us, and renaming them would be a large diff that changes nothing on screen.
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

interface VocabularyRule {
  /** The word the user should never read on these surfaces. Whole word, case-insensitive. */
  readonly banned: RegExp;
  /** The glossary's word for the same concept. */
  readonly use: string;
  /** Why the drift matters, so a future reader can disagree with the rule rather than delete it. */
  readonly why: string;
  /** The surfaces this rule governs, relative to the frontend package root. */
  readonly files: readonly string[];
}

const RULES: readonly VocabularyRule[] = [
  {
    banned: /\bprojects?\b/iu,
    use: "workspace",
    why:
      "The wizard asks the user to choose a workspace, the status bar names the workspace root, and " +
      "the submission gate refuses a write without one. A surface that calls the same thing a " +
      "project is asking about something the user has never been offered.",
    files: [
      "src/features/chat/panel-state.ts",
      "src/features/chat/EmptyState.tsx",
      "src/features/chat/AssistantView.tsx",
      "src/features/chat/rules/RulesEditor.tsx",
      "src/features/chat/composer/submission-gate.ts",
      "src/features/onboarding/OnboardingWizard.tsx",
      "src/features/onboarding/wizard-steps.ts",
      "src/features/sessions/SessionsView.tsx",
      "src/components/layout/Shell.tsx",
    ],
  },
  {
    banned: /\bplugins?\b/iu,
    use: "extension",
    why:
      "The nav entry, the section heading and the palette command all say Extensions. The copy " +
      "inside the section said plugin five times, and the palette filed contributed commands under " +
      "a 'Plugin' category, so the same object had two names one click apart.",
    files: [
      "src/features/settings/sections/Extensions.tsx",
      "src/features/settings/sections/Trust.tsx",
      "src/lib/commands.ts",
    ],
  },
  {
    banned: /\b(?:conversations?|threads?)\b/iu,
    use: "session",
    why:
      "R35.5 already required this of the sessions surface: what is stored and listed is a Session. " +
      "Conversation belongs to Conversation_Mode, which is a different concept — a mode for one " +
      "turn, not a record of many. The chat header's running exchange is deliberately outside this " +
      "rule's file list; the stored thing is what has to read 'session'.",
    files: [
      "src/features/sessions/SessionsView.tsx",
      "src/features/sessions/SessionList.tsx",
      "src/features/sessions/SessionRow.tsx",
      "src/features/sessions/SessionsPanel.tsx",
      "src/features/sessions/SessionDeleteDialog.tsx",
      "src/features/sessions/session-list-model.ts",
    ],
  },
];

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
      for (const file of rule.files) {
        for (const { text, number } of userFacingText(file)) {
          if (rule.banned.test(text)) {
            offenders.push(`${file}:${String(number)} — "${text}" (use "${rule.use}")`);
          }
        }
      }
      expect(offenders, rule.why).toEqual([]);
    });
  }

  it("keeps every governed file readable, so a rule cannot silently cover nothing", () => {
    // The failure this catches is a rename: the file moves, the entry goes stale, and the rule
    // passes over an empty set for ever.
    for (const rule of RULES) {
      for (const file of rule.files) {
        expect(source(file).length, file).toBeGreaterThan(200);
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
