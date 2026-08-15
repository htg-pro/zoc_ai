/**
 * Every registry entry has a reader, and names where that is proven — ui-rebuild UR4.8, UR4.9
 * (task 6.6).
 *
 * 6.1's audit found one *section* with nothing behind it. This is the finer version of the same
 * defect: a setting in `SETTINGS_REGISTRY` gets a label, a description, a control and a durable
 * value, and none of that requires anyone to read it. Two entries were in exactly that state when
 * this was written — `editor.fontSize`, while `MonacoView` handed Monaco a literal `13`, and
 * `agent.reasoningEffort`, whose only mention was an orphaned module no surface imports.
 *
 * ## Why a table and not just a scan
 *
 * The scan below is a floor: it proves some non-test source *mentions* the key. Both defects above
 * would have survived it — a store field nobody consumes is a mention, and so is a dead file. So
 * the load-bearing half is `PROVEN_BY`: each key names the test that asserts its value has an
 * effect, and a new registry entry cannot be added without a line here. That is 6.6's rule
 * mechanised — "grow the registry only alongside the code that reads each new setting" — because
 * the line is impossible to write until the consumer and its test exist.
 *
 * `lib/profiles.ts` is excluded from the scan because a profile preset *writes* settings; a key
 * mentioned only there is still a key nobody reads.
 */
import { describe, expect, it } from "vitest";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";

import { SETTINGS_REGISTRY } from "@/lib/settings";

const SRC = join(__dirname, "..", "..", "..");
const SETTINGS_MODULE = join(SRC, "lib", "settings.ts");
const WRITE_ONLY = [join(SRC, "lib", "profiles.ts")];

/** key → the test that asserts the value reaches something, relative to `src/`. */
const PROVEN_BY: Record<string, string> = {
  "editor.minimap": "__tests__/store.test.ts",
  "editor.stickyScroll": "__tests__/store.test.ts",
  "editor.breadcrumbs": "__tests__/store.test.ts",
  // Not `store.test.ts`: the store field was never the defect. Monaco was handed a literal while
  // the field held the right number, so the proof has to end at the editor's `options`.
  "editor.fontSize": "__tests__/monaco-view.test.tsx",
  "agent.defaultMode": "__tests__/store.test.ts",
  "agent.autonomy": "__tests__/store.test.ts",
  "agent.reasoningEffort": "features/chat/__tests__/store.test.ts",
  "agent.transcriptionBackend": "features/chat/__tests__/voice-input.test.tsx",
  "ui.reduceMotion": "features/settings/__tests__/appearance-wired.test.tsx",
};

function sourceFiles(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir)) {
    const path = join(dir, entry);
    if (statSync(path).isDirectory()) {
      if (entry === "__tests__" || entry === "node_modules") continue;
      sourceFiles(path, out);
      continue;
    }
    if (!/\.tsx?$/.test(entry)) continue;
    if (/\.(test|spec|stories)\./.test(entry)) continue;
    if (path === SETTINGS_MODULE || WRITE_ONLY.includes(path)) continue;
    out.push(path);
  }
  return out;
}

const sources = sourceFiles(SRC).map((path) => ({ path, text: readFileSync(path, "utf8") }));

/**
 * The names a consumer may use instead of the key literal.
 *
 * Two indirections exist in `lib/settings.ts` and both are legitimate: an exported constant
 * (`REDUCE_MOTION_KEY = "ui.reduceMotion"`) and an exported typed accessor whose body reads the key
 * (`getReasoningEffort`). Missing the second would make this test demand that every consumer
 * hard-code a string, which is the opposite of what the module is for.
 */
function aliasesFor(key: string): string[] {
  const module = readFileSync(SETTINGS_MODULE, "utf8");
  const names: string[] = [];
  for (const match of module.matchAll(/export const (\w+) = "([^"]+)"/g)) {
    if (match[2] === key) names.push(match[1]);
  }
  const needles = [`"${key}"`, ...names];
  for (const chunk of module.split(/\nexport (?=(?:async )?function )/).slice(1)) {
    const name = /^(?:async )?function (\w+)/.exec(chunk)?.[1];
    // `set*` deliberately does not count. A key that is only written is the defect this test is
    // about, so `setReasoningEffort` must not be able to satisfy it on its own.
    if (name === undefined || name.startsWith("set")) continue;
    // Up to the next top-level `export`, which `split` has already made the end of the chunk.
    if (needles.some((needle) => chunk.includes(needle))) names.push(name);
  }
  return names;
}

describe("Feature: zoc-ui-rebuild, task 6.6: the registry grows with its readers", () => {
  it.each(SETTINGS_REGISTRY.map((spec) => spec.key))("%s names the test that proves it", (key) => {
    const relative = PROVEN_BY[key];
    expect(relative, `${key} is in the registry with no consumer test named here`).toBeDefined();

    const path = join(SRC, relative);
    expect(existsSync(path), `${relative} does not exist`).toBe(true);
    // A line pointing at an unrelated file is worse than no line, so the named test has to at
    // least talk about this setting.
    const needles = [`"${key}"`, `'${key}'`, ...aliasesFor(key)];
    const text = readFileSync(path, "utf8");
    expect(
      needles.some((needle) => text.includes(needle)),
      `${relative} never mentions ${key}`,
    ).toBe(true);
  });

  it.each(SETTINGS_REGISTRY.map((spec) => spec.key))("%s is mentioned by some source", (key) => {
    const needles = [`"${key}"`, `'${key}'`, ...aliasesFor(key)];
    const readers = sources
      .filter(({ text }) => needles.some((needle) => text.includes(needle)))
      .map(({ path }) => path.slice(SRC.length + 1));

    // The Settings page renders the whole registry generically, so it names no key and cannot be
    // the reader that satisfies this. Anything else counts — this is the floor, and `PROVEN_BY`
    // above is the claim with teeth.
    expect(readers, `${key} is in the registry but nothing reads it`).not.toHaveLength(0);
  });

  it("scans a real tree, so a broken scan cannot pass the suite by finding nothing", () => {
    // The failure mode of a static test: a wrong root, an over-eager exclusion, and every
    // assertion above becomes a claim about an empty list.
    expect(sources.length).toBeGreaterThan(200);
    expect(sources.some(({ path }) => path.endsWith(join("lib", "store.ts")))).toBe(true);
    expect(sources.some(({ path }) => path.includes("__tests__"))).toBe(false);
  });

  it("keeps the table to settings that exist", () => {
    // The other direction: a key removed from the registry leaves a line here claiming a consumer
    // for a setting nobody can set.
    const keys = new Set(SETTINGS_REGISTRY.map((spec) => spec.key));
    expect(Object.keys(PROVEN_BY).filter((key) => !keys.has(key))).toEqual([]);
  });
});
