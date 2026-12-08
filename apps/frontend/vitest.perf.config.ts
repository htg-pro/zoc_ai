/**
 * The `@perf` tier's Vitest config — zoc-agent-chat-rebuild task 17.6.
 *
 * Runs the mounted transcript's deterministic render and RAF budgets separately from the default
 * suite. These checks count commits and preserved events in jsdom; they do not claim browser frame
 * timings. Keeping files serial also supports future browser timing checks without competing runners.
 */
import { defineConfig } from "vitest/config";

import base from "./vitest.config";

// Spread rather than `mergeConfig`: merging *concatenates* array options, so the base config's
// `exclude` — which is what keeps `*.perf.test.*` out of the default gate — would survive the merge and
// exclude the only files this config includes. Vitest then reports "No test files found", which is a
// confusing way to say the two configs disagree.
export default defineConfig({
  ...base,
  test: {
    ...base.test,
    include: ["src/**/*.perf.test.*"],
    exclude: ["node_modules", "dist"],
    testTimeout: 180_000,
    hookTimeout: 180_000,
    pool: "forks",
    fileParallelism: false,
  },
});
