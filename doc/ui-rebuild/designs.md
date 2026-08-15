# Design Document — UI_Rebuild

## Overview

This design turns a working application that looks unfinished into one that looks like
what it is. It is written against a verified tree, and its central discipline is
restraint: five of the seven defects in UR2 were fixed by making an existing mechanism
reach the surface, not by building a new one. Where this document specifies new code —
Diff_Part emission, the settings storage adapter, the Overlay_Editor host, and the four
W3 capabilities — it says which existing seam it attaches to and why that seam and not
another.

Companion to [`requirements.md`](./requirements.md); `UR<n>.<m>` ids refer to it.
[`skills.md`](./skills.md) inventories the assets each section reuses and must be read
first. [`tasks.md`](./tasks.md) is the ordered plan.

## Verified against

Working tree at `main` plus uncommitted changes, 2026-08-11. Facts numbered 1–16 in
`requirements.md` § Verified ground truth are the checked claims this design rests on;
this section records what was measured rather than read.

- `pnpm check` passes: `schema:check → lint → lint:suppressions → traceability →
typecheck → deps:policy → cargo check --workspace`. Lint reports 0 errors and 13
  pre-existing warnings.
- `apps/frontend`: 248 test files, 1746 tests, all passing.
- `apps/agent-runtime`: 44 test files, 577 tests, all passing.
- `pytest scripts/tests`: 7 files, all passing.
- `traceability` reports 269 guarded files clean.
- `cargo test --workspace` baseline: 267 passing, 217 of them in `zoc-studio-desktop`.
- `pnpm build` emits the app's own CSS into `dist/assets/index-*.css`; the largest CSS
  bundle is Monaco's `views-*.css` and does not contain the app's rules. The heaviest JS
  chunks are `index` (2.9 MB), `extensionHost.worker` (1.7 MB), `goToCommands` (1.4 MB),
  `views` (1.0 MB) — Monaco is the bulk of the last two and of `editor.api` (837 kB).
- The shipped `zoc-studio-agent --mcp-server docs` was executed directly and exits 1 with
  `ModuleNotFoundError`. A healthy stdio server, run as `python -m mcp_servers.docs` with
  `services/` on `PYTHONPATH` and stdin at EOF, exits 0 silently. Those two observations
  are the oracle the new smoke test uses.

## Corrections to the requirements' ground truth

Two claims made while triaging the screenshots did not survive verification, and both
would have caused wasted work.

**"Extensions is a placeholder."** It is not. `features/settings/sections/Extensions.tsx`
plus `lib/plugins.ts` plus `PluginMarketplace.tsx` already perform manifest install,
enable/disable, uninstall, host logging, and zip-artifact execution in workers. UR5.5 and
UR5.6 are therefore presentation and an activation audit — not a plugin host.

**"The secrets banner means there is no vault."** It means the opposite.
`apps/desktop/src/secrets.rs` implements the full three-tier ladder including the
durability probe that catches a Linux session keyring accepting a write and forgetting it
at logout. The banner is that probe reporting truthfully. UR4.10 is a tier-selection
defect, and writing a new store would discard working, security-reviewed code.

One correction in the other direction: **"the hunk counter disagrees with the card"** was
filed as cosmetic. It is not a counter defect at all (fact 7) — the producer is missing
and the entire review path is dead. It is now UR2.5 and blocking.

## 0. The design canvas (fact 17), and the one thing it changes

`new_disgn/index.html` arrived after this document's first draft: 23 artboards at 1440×900,
self-contained, with its own `:root`. Read it before implementing any surface below —
re-deriving copy that already exists there is the cheapest mistake available on this
feature.

**It is a layout and copy authority, not a palette proposal.** Its `--bg`, `--surface`,
`--raised` and `--accent` are byte-identical to `--zoc-bg`, `--zoc-panel`, `--zoc-elev-2`
and `--zoc-agent-strong`. It was sampled _from_ the app, so a "new colour from the design"
is a misreading; the only token it adds is a display type stack (`st-05`'s type table).

**The frame map**, so a task can name what it is building against:

| Frames           | Canvas band       | This spec    | App surface today                                 |
| ---------------- | ----------------- | ------------ | ------------------------------------------------- |
| `ob-01`…`ob-06`  | First run         | UR3 / §4     | `features/onboarding/OnboardingWizard.tsx`        |
| `ch-01`…`ch-03`  | Assistant chat    | UR13 / §13   | `features/chat/` — was the right panel only       |
| `wb-01`          | Workbench         | UR5 / §6     | `components/layout/Shell.tsx`                     |
| `ag-01`, `ag-02` | Run + approval    | UR2.1, UR5   | `features/chat/permission/`, `Transcript.tsx`     |
| `rv-01`, `se-01` | Review + sessions | UR2.5 / §3.5 | `features/chat/review/`, `features/sessions/`     |
| `st-01`…`st-09`  | Settings          | UR4 / §5     | `features/settings/` — 15 nav entries, 8 settings |

**Three claims in the canvas that this design refuses**, each for a stated reason, so a
reviewer comparing pixel to product does not file them as omissions:

1. **"Nothing is sent anywhere"** (`ch-01`'s subtitle) is stated unconditionally. It is
   true of the local runtime and false of a configured cloud endpoint, which the same
   canvas offers in `ob-01`. UR13.3 makes the sentence a function of the selected model.
2. **The rail's Agents / Knowledge / Tools entries** name surfaces this build does not
   have. UR13.7 keeps them out, on the canvas's own rule — never render a control that
   would refuse.
3. **Three opener columns** (`ch-01`) are unreadable in the right panel's ~350 px, and
   Tailwind's viewport breakpoints cannot distinguish "panel is narrow" from "window is
   narrow". One stacked layout, correct at both widths, replaces two layouts selected by
   the wrong signal.

## Architecture

### Where this feature touches the three processes

```
apps/frontend (React 18 / TS)
├── styles/globals.css                    §1  .zoc-markdown typography          DONE
├── App.tsx                               §4  first-run gate (first_run_done)
├── components/layout/Shell.tsx           §6  + Overlay_Editor host
├── components/ui/                             UNCHANGED — 22 primitives, reused
├── features/chat/
│   ├── markdown/                              UNCHANGED — pipeline was correct
│   ├── permission/PermissionDock.tsx      §2  retract on run_not_found          DONE
│   ├── review/hunk-selection.ts               UNCHANGED — correct about empty input
│   └── transcript-model.ts                    UNCHANGED — reads the new duration
├── features/onboarding/
│   ├── wizard-steps.ts                    §4  MODEL_DOWNLOADS → Model_Catalog
│   └── OnboardingWizard.tsx               §4  card → full-viewport shell
├── features/settings/
│   ├── SettingsView.tsx                   §5  15-entry nav → grouped cards
│   └── sections/*.tsx                     §5  generic rendering from the registry
├── features/editor/                       §6  reused by the overlay, not forked
└── lib/settings.ts                        §5  storage adapter only

apps/agent-runtime (Node / TS)
├── agent/build-agent.ts                   §3  settlement + durations            DONE
├── agent/writer.ts                             writer.diff() — the unused producer
├── tools/plan.ts                          §3  Diff_Part emission site
└── composition.ts                         §3  writePlan wiring → + writeDiff

apps/desktop (Rust / Tauri v2)
├── src/secrets.rs                         §5  tier-selection audit; crypto UNCHANGED
├── src/workspace.rs                       §5  settings on disk
├── src/llama_server.rs                    §9  single supervisor → Model_Pool
├── src/git.rs                             §9  + worktree lifecycle
└── src/net_guard.rs (new)                 §8  the single Offline_Gate

services/ + scripts/
└── scripts/bundle_sidecar.py              §3  one path list + real smoke test   DONE
```

### The one architectural constraint that governs W1

`SeqFraming` shuts on the terminal lifecycle. `streamRun` writes that lifecycle **inside**
the stream, so anything written after the stream drains is dropped on the floor. This is
why `RunDriver.forceClose` — which does drain in-flight tools into error parts — cannot be
the fix for UR2.4: it only runs on the cancel-grace path, and on a normal end the framing
is already closed by the time it would run.

Every W1 emission therefore happens _while the stream is open_, in `build-agent.ts`'s read
loop. That single fact determines the placement of both the completion settlement (§3.3)
and the duration stamp (§3.4), and it will determine the placement of Diff_Part emission
(§3.5). A reviewer who moves any of them later in the pipeline reintroduces the defect
with a green test suite, because the unit tests drive the stream directly.

## 1. Chat typography (UR1) — DONE

### The decision, and the alternative that was rejected

**Restore what Preflight removed, in one block, in terms of existing tokens.**

`@tailwindcss/typography` was the obvious alternative and was rejected on two grounds.
First, `prose` ships its own colour ramp and its own type scale, so it would either
override the `--zoc-*` tokens or need overriding element by element — which is more CSS
than the block it replaces. Second, it puts two type systems in one column: an answer
would be styled by `prose` while the tool rows beside it are styled by the Token_Set, and
the next person to adjust a heading has to know which system owns it.

### What the block declares, and what it deliberately does not

Structure only: heading ramp with `margin-top: 0` on the first child, list markers and
`padding-inline-start`, paragraph rhythm on `--zoc-leading-answer`, table borders with a
`--zoc-row-bg` header, blockquote on a `--zoc-agent` rule, `hr`, link underline,
`strong`/`em`. Colour, size and leading for the _body_ come from the inline style the
component already sets; inline `code`, `a` and `img` are already handled in the
component's `components` map. The block restores what Preflight took and nothing else.

**No `display` declaration appears anywhere in it.** The streaming-caret rule at line 527
inlines a trailing paragraph so the caret rides the last line. It precedes the new block,
so at equal specificity a `display` below would win on source order and drop the caret to
its own line. The test enumerates every rule in the block and fails if one declares
`display` — the guard is structural, not a comment.

### Why the check parses CSS instead of rendering

`vitest.config.ts` sets `css: false`, so jsdom has no stylesheet at all:
`getComputedStyle(h1).fontSize` returns `""` for every element, and an assertion comparing
`""` to `""` passes forever. `tokens.property.test.ts` already documents this exact
trade-off for custom properties and mirrors token values into TypeScript to work around
it; the typography test follows the same precedent and reads `globals.css` from disk.

The assertions are **relations, not values**: h1 > h2 > h3 > 1em, list markers present,
table borders present, blockquote rule present, every `var()` resolves to a declared
token, and no `display`. A pinned `1.4em` would make a future typographic adjustment a
two-file edit for no added safety. Mutation-checked three ways: h1 flattened to `1em`,
`list-style` reverted to `none`, and a `display: block` added — each fails exactly one
assertion.

## 2. Approval retraction (UR2.1) — DONE

### Why the string was not in the frontend

The message is composed by the runtime at
`apps/agent-runtime/src/http/permission-routes.ts:102` and carries the code
`run_not_found`. Grepping the renderer for the sentence a user can see finds nothing,
which is the trap this defect sat behind. The transcript can outlive its Run: the Run
ends, its rows remain as a record, and a permission part from before the end is still
derivable as "the pending request" — so the dock offers Approve, the POST 404s, and the
old code rendered the runtime's sentence _underneath a live Approve button_.

### Why the branch belongs in the dock

The dock already owns the decision call, and it owns it for a stated reason: the outcome a
user needs — already decided, expired, gone — is about _this_ request, and handing the
panel a callback would put the answer to "did my click land" somewhere other than the
thing that was clicked. The retraction is the same argument one step further: on
`run_not_found` or `decision_window_expired` there is no longer a question, so the request
joins the dock's existing `expired` set and the card goes away. Any other failure keeps
the card and states the reason in the assertive live region, because a live Run whose POST
failed for a transient reason is still answerable.

Reusing the existing `expired` set rather than adding a second piece of state matters: the
set already drives the countdown's own retraction, so both paths converge on one code path
and one rendering, and `pendingApprovalId` in the store is cleared by the effect that
already watches visibility.

## 3. The runtime and the build (UR2.2–UR2.5)

### 3.1 Why the MCP bug was invisible by construction — DONE

Three mechanisms had to line up for this to ship, and each one is individually reasonable:

1. `launch.py` reaches its servers through `importlib.import_module(f"mcp_servers.{name}")`.
   That is the right call in a PyInstaller one-file build, where `sys.executable` is the
   sidecar rather than a Python interpreter — the flag exists precisely so a child process
   can re-enter the same binary.
2. Because the import is dynamic, PyInstaller's static analysis never sees it. `--paths`
   therefore does nothing here: it steers analysis, and there is no import to analyse.
   `--collect-submodules` is the only mechanism that can pull the package in.
3. `collect_submodules` imports the package **for real, in the build interpreter**. The
   build venv carried `services/gateway/src` on `sys.path` but not `services/`, so the
   import failed, the function returned an empty list, and PyInstaller exited 0.

The result was a binary in which every MCP server died instantly, surfacing three
identical "crash - server stream closed" rows — a symptom three layers away from its cause.

### 3.2 The fix is the smoke test; the path list is what makes it pass — DONE

Two changes, and the second is the one that matters long-term.

**One list, two consumers.** `BUNDLE_PATHS` now feeds both PyInstaller's `--paths` and the
`PYTHONPATH` of the subprocess PyInstaller runs in. They were conceptually the same list
all along and drifted because they were written twice.

**A smoke test that can actually fail.** The old test ran `--help`, which returns before
the dynamic import — structurally the one invocation incapable of catching this. The new
one starts each server as a real process with stdin at EOF. The oracle is clean because
both outcomes were measured (§ Verified against): a healthy stdio server reads nothing,
shuts down and exits 0; a missing module exits 1 with a traceback. Sub-second per server.

Server names come from globbing `services/mcp_servers/*.py` rather than from a second copy
of the launcher's allowlist. That inverts a drift risk into a check: a module added to the
directory but not allowlisted fails the build, which is exactly the mistake worth catching.
Verified against the shipped binary: all three servers fail the new test.

### 3.3 Completion settlement (UR2.4) — DONE

`declare_complete` carries no `execute` **by design** — that absence is what makes the
step end with the call unresolved so `hasToolCall` fires. The consequence nobody wired:
the SDK emits no output for it, and `toolStateOf` maps "no output yet" to `running`, so
every completed Run ended with its last row spinning.

The settlement is written immediately after the `tool-input-available` chunk is framed,
and the justification is semantic rather than convenient: **the call is complete the moment
its input is.** There was never anything to wait for. Writing it there also satisfies the
§ Architecture constraint — the loop stops after this step, and the terminal lifecycle
would otherwise shut the framing first.

The output is minimal (`{ ok: true }`). Echoing the model's `summary` back as the output
was considered and rejected: it would duplicate the input into the output for every Run,
and the summary is already rendered from the input.

### 3.4 Durations (UR2.3) — DONE

A per-Run `Map<toolCallId, startMs>` filled at `tool-input-available` — the same marker
`RunDriver` uses for its in-flight set, so the two agree on when a call started — and
`withToolDuration` stamping `providerMetadata.zoc.durationMs` onto the settling chunk.

Three details that are not arbitrary:

- **It runs after `codedToolError`, and merges rather than assigns.** `codedToolError`
  has already put the error taxonomy in `providerMetadata.zoc` for a failed call; a fresh
  object there would erase `code`, `retryable` and `details`.
- **The renderer needs no change.** `zocMetaOf` merges `providerMetadata.zoc`,
  `callProviderMetadata.zoc` and `resultProviderMetadata.zoc` with result last, so a field
  on the settling chunk lands in `meta.durationMs`, which `transcript-model.ts:307` already
  reads.
- **A settlement with no recorded start is passed through untouched**, not stamped with a
  duration measured from nothing.

Map entries are deleted as they settle, so a long Run does not accumulate them. The clock
is the injectable `ctx.now`, which is what lets the test advance it deterministically; the
test asserts a positive duration rather than an exact figure, because an exact figure would
pin how many times `now()` is called inside the stream.

Two existing tests asserted `providerMetadata` with `toEqual` on an exact shape and
legitimately gained a field. They were **extended, not loosened** to `toMatchObject` — per
UR12.4, converting an exact assertion to a partial one stops it guarding the fields it used
to guard.

### 3.5 Diff_Part emission (UR2.5) — DONE, at a corrected site

`writer.diff()` exists at `writer.ts:389`, keyed `${planId}:${path}`, with zero callers.
`composition.ts:251` wires `writePlan` and nothing else. So Review_Tally iterates an empty
set, the footer is structurally "0 of 0", Apply is permanently disabled behind "Select at
least one hunk to apply", and `workspace_apply_hunks` — a shipped, tested tool — cannot be
driven from review at all. The card header's per-file "1 hunk" is read from the plan part's
own `hunkCount`, which is why the two numbers visibly disagree.

**The Review_Tally is not the defect and must not be touched.** It is correct about an
empty input. Changing it to read `hunkCount` would make the footer agree with the header
and leave Apply just as dead, because there would still be no hunk ids to accept.

#### Where emission belongs

**Corrected during implementation, and the correction is in the schema rather than in
taste.** This section originally specified emission from `tools/plan.ts`, immediately after
the plan part and before the pause. `PlanFile` has seven fields — `path`, `action`,
`sourcePath`, `rationale`, `addedLines`, `removedLines`, `hunkCount` — and **none of them is
content**. A plan declares an intention to change six files; the new bytes do not exist yet.
Emitting diffs there would have meant either a second generation pass to invent content the
model has not written, or six Diff_Parts with empty hunk lists, which is the "0 of 0" symptom
by another route.

The content exists exactly once, in `workspace_apply_hunks`'s `files[].unifiedDiff`. That
call is the single gated mutation path (R10.16), so emission goes **inside its `execute` and
outside its gate**:

```ts
execute: async (input) => {
  for (const part of diffPartsOf(input)) ctx.writeDiff?.(part); // before the pause
  return applyGated(input); // the pause, then the write
};
```

`ctx.gated` awaits the decision before calling what it wraps, so the emission has to sit
outside the wrapper rather than inside the callback. What the user sees is the canvas's
`ag-02` frame exactly: the hunks in the transcript, and the approval dock asking about the
call that produced them. The seam is the one `writePlan` established — a structurally typed
`writeDiff` injected at `composition.ts`, so `registry.ts` still knows nothing about the
writer or its `seq` machinery.

#### Three contracts that must hold at once

`hunk-selection.ts` is the consumer and it already encodes three behaviours the producer
has to respect:

1. **Decisions are keyed by `hunkId` within `planId` and path.** So ids must be unique
   within a file and stable across a re-emission of the same proposal. An id derived from
   ordinal position is the trap: regenerate the plan, and a decision recorded against
   "hunk 2" silently applies to a different region. The id must be derived from content —
   a hash over the hunk's header and body — so the same hunk keeps its id and a changed
   hunk gets a new one, which correctly invalidates the old decision.
2. **A hunkless file is one file-level decision** (`FILE_LEVEL_DECISION`), so a pure rename
   stays reviewable. The producer must therefore be willing to emit a Diff_Part with an
   empty `hunks` array rather than skipping the file.
3. **Staleness is decided by comparing on-disk content**, and a stale file contributes to
   `staleFiles` and to nothing else. The Diff_Part must carry whatever basis that comparison
   reads, or every file looks stale.

And `workspace_apply_hunks` consumes the same ids, so the round trip is
producer → Review_Tally → apply, with one id space.

#### Which differ

**None, as it turns out.** The diff is not computed here: the model writes the unified diff
and the tool carries it, so what the producer needs is a _parse_ — split on `@@` headers,
read the four range numbers, keep the body. `diff@^9.0.0` (a frontend dependency) and
`crates/hotpath/src/patch.rs` both remain the only differs in the repo, and no dependency was
added to `agent-runtime` for twenty lines of header grammar.

The id is `sha256(path + oldStart + body).slice(0, 12)`. `oldStart` is in the hash and the
`@@` header is not, and that pairing is what makes the two guards hold at once: the id is
unique for two textually identical hunks in one file, and it does **not** move when an
earlier hunk changes size — `newStart` would have. An ordinal id passes "same proposal, same
ids" and fails "one changed hunk, one changed id", which is why both assertions exist.

#### Order of work

The test came first and it is a runtime test, but the failing test that mattered was the
cross-boundary one: `features/chat/__tests__/review-round-trip.test.ts` imports the runtime's
`diffPartsOf` by relative path and asserts the tally counts what the runtime emitted, that
`applicableHunks` hands back the same ids, and that `hunkLines` numbers the emitted patch
from the file's own line numbers. A hand-written fixture would have passed while the two ends
disagreed, which is exactly the failure this phase repairs. The path is relative rather than a
package export because `diff-parts.ts` imports `node:crypto` — fine in the runtime and in a
Vitest process, and a broken renderer bundle if production code ever reached for it.

**What is still open after this phase.** `ChatPanelHost` supplies no `ReviewSurface`, so the
hunks now render and per-hunk _apply_ still has no handler behind it; the gate's approve/reject
decides the whole call. That is UR2.5.8's remainder and needs a store action, not a producer.

## 4. First run (UR3) — frame DONE

### What shipped, and the one thing it moved

The frame is an aside plus one content column, replacing a 512 px centred card:

```
┌─ WizardAside (300px, hidden < 900px) ─┐┌─ content, max-w 720px ────────────┐
│ mark · "local-first coding agent"     ││ STEP n OF 6                       │
│ ① Welcome ② Workspace ③ Model …       ││ <h2> in --zoc-font-display        │
│ CHOSEN SO FAR  workspace / model / …  ││ the step's own controls, unchanged │
│ measured hardware, once it exists     ││ Back · hint · Continue            │
│ "Nothing leaves this machine unless…" ││                                   │
└───────────────────────────────────────┘└───────────────────────────────────┘
```

The progress indicator moved **into the aside**, which is the canvas's own note on `ob-01`: a meter
across the top of the content competes with the headline for the first thing the eye lands on. Naming
the steps is the other half — five anonymous segments told the user only that there was more.

`WIZARD_STEP_LABELS` and `chosenSoFar` are pure and live in `wizard-steps.ts`, so the aside is
assertable without mounting a wizard. Two decisions inside them are worth keeping:

- **The labels are this app's vocabulary, not the canvas's.** `ob-01` lists Runtime / Model /
  Workspace / Autonomy / Index; this machine's order is welcome → workspace → model → hardware →
  telemetry → ready. Borrowing the canvas's names would mislabel four of six steps, and the step
  order is the machine's — which this section does not touch.
- **Telemetry is reported only after the step that decides it.** `telemetry: false` is the default
  rather than an answer, and printing "off" in the summary on step 2 claims the user answered a
  question they have not seen.

The six step headlines share one declaration of the display stack, so the serif cannot end up on
five of them. Everything below each headline — the controls, the commit calls, the banners — is
untouched, which is what makes `src/__tests__/onboarding.test.tsx`'s six-step walkthrough the guard
that made this safe: it drives every step by accessible name and fails the moment a heading stops
being one.

### Keep the machine, replace the frame

`wizard-steps.ts` is pure, dependency-free, and models the flow correctly: six ordered
steps, `canAdvance` gating that blocks the model step until a model is configured and
blocks every step while the sidecar is restarting, `CommitEffect[]` lists that keep
"persist → mirror → reload → advance" in order, and `reduceSidecarWait` with an injectable
clock and a 30-second deadline. 19 tests cover it. **None of that changes.**

What changes is the container. Today: a ~510×250 card centred over a dimmed, inert
application, with five anonymous progress segments. The reference is full-bleed.

```
┌─────────────────────────────────────────────────────────────────────────┐
│  ← Back                                                    Skip  →     │
│                                                                         │
│                                                                         │
│                              ◈  (Zoc mark, 48px)                        │
│                                                                         │
│                        Your first model                                 │
│              Download a model to run entirely on your machine.          │
│                                                                         │
│         ┌───────────────────────────────────────────────────────┐       │
│         │ Qwen2.5-Coder-7B-Instruct              ✓  Q4_K_M  7B  │       │
│         │ Best all-round local coder. Fits your 12 GB GPU.      │       │
│         └───────────────────────────────────────────────────────┘       │
│                                                                         │
│              ┌──────────────────────────────────────────┐               │
│              │  ↓  Download Qwen2.5-Coder-7B · 4.7 GB   │               │
│              └──────────────────────────────────────────┘               │
│                          Skip for now                                   │
│                                                                         │
│   ●───────●───────●───────○───────○───────○                             │
│   Welcome Folder  Model  Hardware Privacy Ready                         │
└─────────────────────────────────────────────────────────────────────────┘
```

Three things in that sketch are requirements rather than taste. The step indicator carries
**names** (UR3.2) — a bar the user cannot read tells them only that there is more. The
primary action states its own consequence, a model name and a byte size (UR6.8), rather
than "Continue". And the skip affordance is present but quiet, because a first run that
cannot be escaped is a worse first run.

### The download step is the substantive change

`MODEL_DOWNLOADS` (`wizard-steps.ts:27-47`) is three huggingface.co URLs opened in a
browser. The application ships a complete downloader with cancel, resume, disk accounting
and hardware fit. Sending a first-time user to a browser to find a `.gguf`, then back to a
file picker, is the single worst moment in the current product — and it is worst precisely
because the machinery to avoid it is already built and tested.

The sequence, all existing API:

```
describeRecommendation(hardware)        →  the default, one click            (UR3.7)
searchCatalog(query)                   →  optional, if the user browses
repoFiles(repoId)                      →  choose the quantisation
describeFit(...)                       →  "fits your 12 GB GPU" / a warning
startDownload(repoId, filename)        →  returns a downloadId
subscribeDownloadProgress(cb)          →  bytes, ETA (formatBytes, formatEta)
cancelDownload(downloadId)             →  the control beside the bar
resumeDownload(repoId, filename)       →  after an interrupted attempt
   ↓ on complete
model-catalog-register.ts              →  writes the LocalModel record       (UR3.6)
   ↓
commitModelStep's existing
  { kind: "register-local-model" }     →  unchanged reducer
```

The commit reducer is untouched: only _how the path was obtained_ changes. That is what
keeps UR3.3 satisfiable — the machine's tests do not know or care where the path came from.

### Two shapes, because the Catalog_Toggle is off by default

A7 is a design constraint, not a footnote. `catalogEnabled` defaults **off**, and every
network-touching catalog command checks it. So the model step has two renderings:

| Catalog_Toggle | Model step                                                                          |
| -------------- | ----------------------------------------------------------------------------------- |
| on             | recommendation card, inline download with progress/cancel/resume, browse affordance |
| off            | manual `.gguf` picker, plus one line: the catalog is off, and where to turn it on   |

What it must never do is render a download button that then refuses (UR3.8). That is the
same class of defect as UR2 — a control that lies about what it will do.

### The re-run path

First run is gated on Rust-side `first_run_done` (`workspace.rs:142`), read through
`desktopConfigGet()` in `App.tsx`. UR3.9 needs a way back in, so Settings gets an action
that clears the flag and mounts the wizard, which means the wizard must be mountable
outside the first-run gate — a prop, not a new component.

## 5. Settings (UR4)

### Storage adapter, not a rewrite

`lib/settings.ts` is pure and dependency-free, and that is exactly what makes it testable
without a DOM. The registry shape, the `default < user < workspace` resolution and the
pub/sub **stay byte-for-byte**. Only the read/write pair behind them moves:

```
             ┌───────────────────────────────────────────┐
             │  Settings_Registry  (pure, UNCHANGED)     │
             │  SettingSpec[] · resolve() · subscribe()   │
             └──────────────────┬────────────────────────┘
                                │
                    ┌───────────┴────────────┐
                    │   Settings_Store        │  ← the only new code
                    │   (adapter selection)   │
                    └───────────┬────────────┘
                    ┌───────────┴────────────┐
        isTauri()   │                        │  no Tauri host
                    ▼                        ▼
      user  → app config dir            localStorage
      workspace → .zoc/settings.json    (jsdom, Ladle)
```

The fallback is not a nicety: jsdom and Ladle have no Tauri host, and 248 test files plus
the story set depend on settings resolving. Removing it to "clean up" would take the suite
down with it (UR4.5).

Writes are whole-file and debounced, mirroring how `local-models.ts` already persists
through Desktop_Core — one convention for one kind of state, rather than a second
persistence idiom.

### Why the registry is small, and why that is not the bug

Eight settings across two categories behind fifteen nav entries looks like an unfinished
screen, and the instinct is to add rows. The registry's own comment is the counter-argument:
it lists only settings that `applyEffectiveSettings()` actually pushes into runtime state,
so **every entry does something**. Padding it produces controls that lie, which is the class
of defect UR2 exists to eliminate. Hence UR4.8: the registry grows alongside the code that
reads each new setting, and UR4.9: a section with nothing wired says so.

### Rendering generically is the mechanism, not the style

`SettingSpec` already carries `label`, `description`, `category`, `type`, `options`, `min`
and `max` — enough to render a row without knowing which setting it is. So the card layout
is a function of the registry, and adding a setting is a one-line registry change plus its
consumer. A hand-built section that bypasses the registry to draw its own controls is the
thing to avoid (UR4.7): it is how a control comes to exist with nothing behind it.

```
┌─ Editor ──────────────────────────────────────────────────────────┐
│  Minimap                                                    ( ●)  │
│  Show the minimap overview on the right edge of the editor.       │
│  editor.minimap                                                   │
│  ───────────────────────────────────────────────────────────────  │
│  Font Size                                                 [ 13 ] │
│  Controls the editor font size in pixels.                         │
│  editor.fontSize                                                  │
└───────────────────────────────────────────────────────────────────┘
```

### The keychain banner is a diagnosis, not a warning

`secrets.rs` tries the OS keychain, **probes it for durability**, and falls through to an
XChaCha20-Poly1305 vault under an Argon2id-derived key when the probe fails. The probe
exists because on Linux a write can succeed against a _session_ keyring that is wiped at
logout — precisely the case the banner is reporting. So the banner is working code telling
the truth, and tier 2 is not being reached.

The investigation is therefore narrow and ordered: does the probe report failure as
designed; is vault creation attempted; does it succeed; is the tier ordering what the
module documents. **No new crypto and no new store** (UR4.10). Then the banner earns its
place by naming the active tier and the one action that would improve it, and disappearing
when a durable tier is reached (UR4.11, UR4.12) — a banner that never goes away is
furniture, and users stop reading furniture.

## 6. Overlay_Editor and Extensions (UR5)

### One Monaco stack, and the measurement that settles it

Monaco is the heaviest thing in the bundle: `goToCommands` 1.4 MB, `views` 1.0 MB,
`messageController` 847 kB, `editor.api` 837 kB, plus a 1.7 MB extension-host worker. A
second editor instance would duplicate that and — worse than the bytes — give two sources
of truth for one dirty buffer, so a file open in both the dock and the overlay could be
saved from either with different contents.

The design follows a precedent already in the tree: `features/chat/markdown/highlight.ts`
needed syntax highlighting and borrowed `monaco.editor.colorize` rather than shipping
Shiki's grammars beside Monaco's. Same rule here — the overlay is a
`components/ui/dialog.tsx` host that mounts the existing editor component from
`features/editor/`.

```
┌──────────────────────────────────────────────────────────────┐
│  ◫  session.ts   src/auth/            ⤢ expand      ✕ close  │
├──────────────────────────────────────────────────────────────┤
│   1  import { issueToken } from "./token";        ▏▏▎        │
│   2                                               ▏▏         │  minimap
│   3  export function createSession(userId: string) {         │
│   4    const token = issueToken(userId);          ▏▏▎        │
│ …                                                            │
└──────────────────────────────────────────────────────────────┘
```

Focus behaviour is specified because it is where overlays usually fail: focus is trapped
while open, `Escape` closes, and focus returns to the invoker (UR5.3). The pattern already
exists — `features/chat/__tests__/focus-trapping.property.test.tsx` — and should be
followed rather than reinvented. Unsaved changes are not discarded silently on close
(UR5.4).

### Extensions is presentation plus an audit

The host works (§ Corrections). What is missing is honesty about activation: a manifest can
declare a command the host never registered, and today nothing says so. `lib/plugins.ts`
already logs a rejection when a plugin registers an undeclared or inactive command, so the
data exists — it is a log line, not a surface. UR5.6 turns it into per-contribution-point
state, using the reference's "Engines & Frameworks" pattern: name, version badge, action,
and a state chip that reads `Latest version` / `Update available` / `Non compatible` in the
same visual grammar as everything else.

## 7. Brand system (UR6)

### The rules, and why each one is a rule

`ZocMark` already ships four variants with a documented 16 px legibility floor and a
running-state animation gated on reduced motion. The brand work is not new artwork; it is
applying what exists consistently and then not spending it.

**Violet is reserved.** `--zoc-agent` marks agent-authored content, the primary action, and
the active state of a control — nothing else. This generalises R17.2's existing rule that
ember means "blocked on you" and nothing else. The reasoning is the same in both cases: an
accent applied to ordinary chrome stops carrying information, and once it stops carrying
information the surface needs a _second_ accent to say "look here", which is how a product
ends up with four.

**Type comes from the scale.** `--zoc-text-answer` / `--zoc-text-body` / `--zoc-text-meta`
/ `--zoc-text-label` with their paired leadings. The existing panel's own diagnosis was
that a `read_file` breadcrumb was typographically identical to the answer the user asked
for; new surfaces must not reintroduce that by writing literals.

**Motion is budgeted.** Transform and opacity only, through `resolveMotionVariant` and
`useMotionBudgetProps`, honouring `prefers-reduced-motion`. A local `transition:` on a new
component bypasses the budget and the reduced-motion gate at once.

**Labels state consequences.** "Download gemma-4-e4b · 6.33 GB" over "Continue"; "Apply
(4)" over "Apply". Where an action has a magnitude — a size, a count, a destination — the
label carries it (UR6.8). This is what makes a surface feel considered rather than
generic, and it costs nothing.

**One word per concept.** A workspace is not a project on the next screen (UR6.9). The
glossary in `requirements.md` is the reference.

## 8. Offline_Gate (UR8)

### One gate, because a policy enforced at N call sites is enforced at N−1

Egress today: huggingface.co from `model_catalog.rs`, cloud provider adapters from the
runtime, MCP servers (arbitrary, user-configured), the Tauri updater, and provider-native
web search. Only the first is gated, by `catalogEnabled`.

The design is a single Rust-side guard that every outbound client passes through, refusing
non-loopback destinations while offline mode is on. The alternative — a check at each call
site — is rejected on a simple argument: the next call site added will not have it, and the
failure is silent egress from a product whose selling point is that it does not do that.

Tool visibility is filtered at registry build time rather than at call time (UR8.3).
`tools/registry.ts` already builds a per-mode registry, so per-egress-policy is the same
seam; a network tool that exists and refuses burns a model step and produces a confusing
transcript.

### The test is the deliverable

UR8.5 says this outright. Competitors document offline modes; the credible version is one
that is enforced and _proven_, with an integration test that drives catalog, providers,
MCP, updater and web search and asserts refusal on each. Without that test this feature is
a checkbox, and a documented guarantee that is not enforced is worse than no guarantee at
all — it converts a limitation into a broken promise.

An environment-variable form (UR8.8) exists so the guarantee can be asserted against the
_packaged_ build and in CI, not only through the settings UI.

## 9. W3 architecture sketches (UR7, UR9, UR10)

**Provenance (UR7).** `ApplyReceipt` gains `runId`, `modelId`, mode, prompt hash and
timestamp. The ledger is append-only under `.zoc/`, joined to `CheckpointStore` by
checkpoint id so provenance and rollback describe one event rather than two overlapping
accounts. Queries are by path and line range and are answered from the ledger, not from
git — git knows who committed, not which model wrote. UR7.9 matters for honesty: when a
file is edited outside the app the record's basis no longer matches disk, and the surface
must report the record as superseded rather than keep claiming the agent wrote those lines.

**Worktrees (UR9).** `git worktree add` per Run into `.zoc/worktrees/<runId>`; the Run's
workspace root becomes that path. This works without a sidecar restart because the Gateway
deliberately does _not_ pin the workspace as an immutable `create_app(workspace_root=…)`
override — `launch.py`'s own note records that pinning froze the root for the process's
life and made a folder change invisible until restart. Merge-back is a review of the
worktree diff against the base. Cleanup on abandon, degrade with a stated reason in a
non-repo workspace.

**Routing (UR10).** `llama_server.rs`'s supervisor becomes a pool: dynamic ports replacing
`const PORT = 8080`, one supervisor per resident model, the existing four-state machine per
entry rather than one global. The routing policy sits above the pool and is overridable
(UR10.4), because an automatic choice the user cannot correct is worse than no automation.
Single-model remains the default (UR10.6) — a user who wants one model should get one
process.

## 10. Error handling

The pattern across every surface here is the one UR2 generalises: **one region owns a
failure, and it is the region that owns the recovery.**

| Failure                 | Where it states itself                   | Recovery                           |
| ----------------------- | ---------------------------------------- | ---------------------------------- |
| Decision POST 404/410   | request retracted, no message            | none needed — the question is gone |
| Decision POST other     | dock's assertive live region             | the controls stay live             |
| Tool call failed        | the tool row, with its taxonomy code     | the model usually corrects itself  |
| Model load failed       | the step's one banner, which owns Retry  | Retry                              |
| Download failed         | the download row                         | resume, or discard                 |
| Catalog disabled        | one line beside the manual picker        | a link to the setting              |
| Secrets degraded        | the tier banner, naming the tier         | the one action that improves it    |
| Offline refusal         | the calling surface, naming offline mode | turn it off, or continue offline   |
| Apply partial failure   | the apply receipt, naming files written  | rollback to the checkpoint         |
| Worktree merge conflict | the review surface                       | resolve, keep, or abandon          |

Two rules fall out of that table. A hint explaining why an advance control is disabled must
not restate a failure that does not disable it — that was the exact shape of UR2.6. And a
retraction is not an error: when the thing being asked about is gone, the honest surface
asks nothing, rather than showing an error under a live control.

## 11. Testing strategy

### What each layer can and cannot prove

| Layer                 | Proves                                | Blind to                     |
| --------------------- | ------------------------------------- | ---------------------------- |
| CSS parsing           | rules exist and relate                | whether they render          |
| jsdom unit            | logic, DOM structure, a11y attributes | anything CSS or layout       |
| property test         | invariants over generated input       | a vacuous oracle             |
| runtime stream test   | emission order, part content          | the renderer's reading of it |
| pytest over the build | the packaged artifact behaves         | the UI around it             |
| manual packaged run   | the whole path                        | regressions, next week       |

The manual row is not a failure of rigour; UR11 records that the three deliberately-manual
checks in `../tasks.md` are manual because automating them means a cold CMake build of a
200k-line C++ tree on every commit.

### The four ways a test here has passed while asserting nothing

Recorded because this repository has hit all four, and each has a countermeasure that is
now a requirement (UR12):

1. **jsdom loads no CSS.** `getComputedStyle` returns `""`; comparing `""` to `""` passes.
   Countermeasure: parse the stylesheet (UR12.2).
2. **A refusing mock.** A mock that rejects every call makes the "it handled the failure"
   test pass and the real path untested. Countermeasure: assert the mock was exercised
   (UR12.3).
3. **An exact assertion loosened.** `toEqual` → `toMatchObject` to accommodate a new field
   stops guarding every field it used to. Countermeasure: extend, do not loosen (UR12.4).
4. **No mutation check.** The test passes before the fix and after it. Countermeasure:
   break it deliberately and watch it fail (UR12.1).

### Per-area coverage this design commits to

- **UR1** — one test file parsing `globals.css`, six assertions, mutation-checked three
  ways. Done.
- **UR2.1** — a dock test driving a rejection carrying `run_not_found` and asserting the
  card is gone and no failure region rendered. Done, mutation-checked.
- **UR2.2** — the build's own smoke test, per server, against the packaged binary. Done;
  verified to fail against the currently-shipped binary.
- **UR2.3/2.4** — runtime stream tests asserting a settlement exists for the completion
  call, that it precedes the terminal lifecycle, and that a duration is positive under an
  advancing injected clock. Done, mutation-checked.
- **UR2.5** — a runtime test first (emission before the pause), then a round-trip test
  through Review_Tally into apply, then the two edge shapes: hunkless file, stale file.
- **UR3** — the 19 existing wizard tests must pass unmodified; new coverage is the two
  Catalog_Toggle renderings and a cancelled download.
- **UR4** — a store test proving a value survives a simulated restart _and_ a cleared
  `localStorage`; the fallback path keeps its own test so removing it fails loudly.
- **UR5** — focus trap, `Escape`, and focus return, following the existing property test;
  plus a bundle assertion that the chunk count did not grow.
- **UR8** — the integration test _is_ the requirement.

## 12. Sequencing and risk

```
W1 (this week)   1 typography ──► 2 approval ──► 3 MCP ──► 3.3/3.4 runtime ──► 3.5 Diff_Part
                       DONE          DONE         DONE          DONE              NEXT
W2               13 assistant ──► 4 first run ──► 5 settings ──► 6 overlay/extensions ──► 7 brand pass
                     DONE
W3               7 provenance ──► 8 offline ──► 9 worktrees ──► 10 routing
```

Order within W1 is fixed by dependency: nothing depends on typography, so it went first as
the loudest complaint with the smallest diff; Diff_Part emission is last because it is the
only W1 item that is a feature rather than a repair.

W3's order is fixed by leverage and dependency: provenance carries the strongest claim for
the smallest diff and attaches to a receipt that already exists; routing is last because it
needs the multi-process supervision that worktree isolation forces the design to confront.

**The three risks worth naming.** Diff_Part hunk ids are the one place a subtle mistake is
silent and destructive — a positional id applies a stale decision to the wrong region, and
the user sees a correct-looking apply. The settings storage move can take the whole test
suite down if the `localStorage` fallback is dropped. And the brand pass (UR6) is the phase
most likely to be declared done without being done, because "applied consistently" has no
compiler; the countermeasure is that UR6.5–UR6.7 are mechanical and greppable — literals,
radii, and local transitions — rather than matters of taste.

## 13. The Assistant surface (UR13) — DONE

### The inversion, and how small it is

The Chat_Surface was already complete: 179 modules, one `useChat` instance keyed by Session,
a transport that owns resumption, a restored transcript, a permission dock, a review surface.
What it did not have was room. `Shell.tsx` gave it the right panel — the narrowest pane in
the window — beside an editor whose first frame contains no file, because `openFiles` is
empty until something opens one.

So this section adds no chat logic. It adds a `MainView` and a composition:

```
MainView "chat" ──► AssistantView ──► Session rail (SessionList, R35.2's one list)
                                 └──► ChatPanelHost (unchanged) at max-w:--zoc-measure
```

`ChatPanelHost` is the seam that makes this cheap, and it is the reason 25.6 wrote it: both
call sites hand the panel the same props, so the full-window surface and the right panel
cannot drift into being two different chats. The measure is applied to the host's own root
rather than to each child — one class covers the header, the transcript, the dock and the
composer, so a row added later inherits the column instead of having to remember it.

### Why the right panel is suppressed rather than left alone

Two `ChatPanel` instances on one `sessionId` construct two `ZocChatTransport`s. Each one
tracks its own `activeRun` and each would call `reconnectToStream` for the same Run — two
readers racing one stream, and the loser burns its five reconnect attempts. `Shell` drops
the right panel while the Assistant is the main view, which is also what the canvas shows:
`ch-01` has one column and one rail.

The Explorer and the bottom dock are suppressed on the same view for a weaker reason —
they are the workbench's furniture, and the canvas gives the assistant its own rail instead.
This is a deliberate simplification with a known ceiling, marked `ponytail:` at the site:
`ch-02` puts Changes / Terminal / Context in a **right rail beside the column**, which is
where the dock's content belongs on this surface. Until that rail exists, `⌘J` on the
Assistant view toggles a dock nobody can see; the Activity bar's own entries switch to the
editor, which is where the dock is real.

### The home surface, and the one CSS decision worth recording

`ch-01` centres the composer with the greeting rather than pinning it to the bottom of an
empty window. The naive way to get that is a second layout for the empty case, which
duplicates the dock and composer subtrees; the mechanism used instead is one wrapper whose
class is `display: contents` while a transcript exists:

```tsx
<div className={empty ? "flex min-h-0 flex-1 flex-col overflow-y-auto" : "contents"}>
```

`contents` removes the box from layout entirely, so in the transcript case the children
participate in the panel's column exactly as they did before the wrapper existed. That
matters more than the elegance: `Transcript` measures its own scroll parent, and Property 48
asserts anchoring against it. A wrapper that stayed a real box in the streaming case would
have moved that parent and made the anchoring guard measure the wrong element.

Inside the centred case the group is positioned with `m-auto`, not `justify-center`. A
centred flex line whose content exceeds its container puts the overflow _above_ the scroll
origin, where it cannot be scrolled to; auto margins collapse to zero instead, so a short
window scrolls to the greeting rather than hiding it.

Three copy decisions, each of which the canvas gets wrong for this build:

- **The greeting** is time-banded by a pure function over an injected clock, so it can be
  asserted at 11:59 and 12:00 without freezing time for the module. The canvas's
  "Good afternoon, **Sanjeev**" is dropped: this product has no account (`se-01`'s own
  footer says "local · no account") and there is no name to use.
- **The subtitle** names the model and what running on it means for the data, per UR13.3.
- **The openers** each carry a line stating what the prompt will do. "Review my changes"
  alone could mean a lint, a diff read, or a test run; a user who cannot predict the prompt
  reads all three titles and then types their own.

And the composer no longer calls the first message a follow-up. The placeholder is derived
from the census the context meter already reads, so the two cannot disagree about whether a
Session has said anything.

### What this section deliberately leaves for later

`ch-02`'s right rail (Changes / Terminal / Context tabs), `ch-03`'s floating editor popover
— that is UR5.1's Overlay_Editor and is specified in §6 — and the rail's day grouping with
per-session `+86 −12` deltas, which needs a diffstat per Session that no store action
currently produces. Each is a surface of its own, and none of them blocks the inversion.
