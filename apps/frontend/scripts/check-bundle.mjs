#!/usr/bin/env node
/**
 * The startup budget, enforced — 06-polish.md §6.4 "Startup".
 *
 * ## Why this is a build step and not a test
 *
 * `bundle-baseline.json` has been in this repo for months and **nothing read it**. Its `entryBytes` said
 * 1,545,228 and the entry chunk was 812,712; its `monacoChunkBytes` described chunks the tree no longer
 * produces. A budget nobody checks is a comment with a `.json` extension, and the way it went stale is
 * exactly the way a budget always does: the only thing that could have caught the drift was a run that
 * measures a real `dist/`, and no such run existed.
 *
 * A Vitest case would have had the opposite problem. `pnpm test` runs against sources with no `dist/` in
 * sight, so the case would have to skip when the directory is missing — and a guard that skips on the
 * common path is the silent pass `src/__tests__/surfaces.ts` warns about at length. Wiring the check into
 * `pnpm build` means it runs when, and only when, there is something to measure, and it cannot be vacuous:
 * a missing `dist/` is a failure here, not a skip.
 *
 * ## What it enforces
 *
 * Two things, both about the first frame rather than total bytes:
 *
 *   1. **The entry chunk's ceiling.** This is the JavaScript the window parses before it can draw
 *      anything, and it is the number that decides whether a cold start feels instant or slow. Total
 *      download size is not interesting for a desktop app whose assets are on local disk; parse and
 *      execute time is.
 *   2. **That §6.4's lazy modules are actually lazy.** A code-split module goes back into the entry chunk
 *      the moment one importer imports it statically, silently, with the app still working — Rollup even
 *      says so in a line nobody reads ("dynamically imported ... but also statically imported ..."). That
 *      is how the Code/Diff popup ended up in the initial chunk. Naming the modules that must have their
 *      own chunk turns that from a warning into a failed build.
 *
 * Usage: `node scripts/check-bundle.mjs` from `apps/frontend`, after `vite build`.
 */

import { readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const dist = join(root, "dist");
const assets = join(dist, "assets");

/** Fail with a message the person who broke the budget can act on, not a stack trace. */
function fail(message) {
  console.error(`\nbundle budget: ${message}\n`);
  process.exit(1);
}

let baseline;
try {
  baseline = JSON.parse(readFileSync(join(root, "bundle-baseline.json"), "utf8"));
} catch (cause) {
  fail(`bundle-baseline.json is missing or not JSON (${cause.message})`);
}

let html;
try {
  html = readFileSync(join(dist, "index.html"), "utf8");
} catch {
  fail("no dist/index.html — run `vite build` first. This check is not allowed to skip.");
}

// The entry is whatever index.html loads, read from the HTML rather than guessed from a filename: the
// hash changes every build and `index-*.js` matches several chunks.
const entryMatch = /<script[^>]+src="\/assets\/([^"]+\.js)"/u.exec(html);
if (entryMatch === null) fail("dist/index.html loads no module script");
const entryName = entryMatch[1];

const entryBytes = statSync(join(assets, entryName)).size;
const limit = baseline.entryMaxBytes;
if (typeof limit !== "number" || limit <= 0) {
  fail("bundle-baseline.json needs a positive `entryMaxBytes`");
}

const built = readdirSync(assets);
/** Every module §6.4 requires to be out of the initial chunk must have a chunk of its own. */
const missing = (baseline.lazyChunks ?? []).filter(
  (name) => !built.some((file) => file.startsWith(`${name}-`) && file.endsWith(".js")),
);

const kb = (bytes) => `${(bytes / 1000).toFixed(1)} kB`;

if (missing.length > 0) {
  fail(
    `these modules must be code-split and are not — they have no chunk in dist/assets, so they are in ` +
      `the entry chunk: ${missing.join(", ")}. A static import from any module puts them back; check the ` +
      `build's "dynamically imported ... but also statically imported" warning.`,
  );
}

if (entryBytes > limit) {
  fail(
    `the entry chunk is ${kb(entryBytes)}, over the ${kb(limit)} budget by ${kb(entryBytes - limit)}.\n` +
      `  That is JavaScript parsed before the window can draw. Either lazy-load what the first frame does\n` +
      `  not need (see src/screens/lazy.ts) or raise \`entryMaxBytes\` in bundle-baseline.json deliberately,\n` +
      `  in a commit that says why.`,
  );
}

console.log(
  `bundle budget: entry ${kb(entryBytes)} of ${kb(limit)} (${Math.round((entryBytes / limit) * 100)}%), ` +
    `${String((baseline.lazyChunks ?? []).length)} required chunks split, ${String(built.filter((f) => f.endsWith(".js")).length)} chunks total`,
);
