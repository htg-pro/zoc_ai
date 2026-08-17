# Implementation Plan — UI_Rebuild

## Overview

The plan runs repairs before features, and inside W1 it runs the CSS fix first because it
is the loudest complaint with the smallest diff. The ordering rule for the rest is
dependency, not size: Diff_Part emission is last in W1 because it is the only W1 item that
adds a producer rather than repairing one, and W3's order is fixed by leverage — provenance
attaches to a receipt that already exists, routing needs the multi-process supervision that
worktree isolation forces the design to confront.

Implementation languages: TypeScript / React 18 / TSX for `apps/frontend` and
`apps/agent-runtime`, Rust for `apps/desktop`, Python for `services/` and `scripts/`.

Every task leaves the Build_Gate green: `pnpm check && pnpm test`, plus
`pytest scripts/tests` for anything under `scripts/`, and `cargo test --workspace` for
anything under `apps/desktop`.

Markers used below:

- `[Rust]` — modifies `apps/desktop`; requires `cargo check --workspace` and
  `cargo test --workspace`.
- `[Build]` — modifies the packaging path; requires `pytest scripts/tests` and a real
  bundle run to verify.
- `[Security-relevant]` — changes a trust boundary; review as a security change.
- `[Guard]` bullets are the measurable assertion the task leaves behind. A task with
  non-trivial logic and no `[Guard]` bullet is not finished (UR12.1).

## Status (2026-08-15)

| Wave                  | Phases                         | State                                           |
| --------------------- | ------------------------------ | ----------------------------------------------- |
| W1 — Truth            | 1, 2, 3                        | done                                            |
| W2 — Product          | **13**, **4**, **5**, **6**, 7 | done (5.8 is a manual walk, 5.9 deferred)       |
| W3 — Reason to choose | 8, 9, 10, 11                   | 8, 9 done; 10 done but 10.5; 11 unstarted       |
| Release               | 12                             | 12.1 and 12.7 done; 12.2–12.6 are manual passes |

Phase 13 leads W2 despite its number: it arrived with the design canvas (fact 17) after
Phases 4–7 were written, and it is the only W2 item that changes what the user sees on
launch rather than what they see after navigating somewhere. Phase 4 followed it and is now
done at a corrected emission site (designs §3.5), 4.9 included: per-hunk Apply needed no store
action — it is the pending write's approval, narrowed, and what was broken was the panel reading the
dock's focus bookkeeping as "which request is pending".

Baseline to regress against, measured after Phase 3: `apps/frontend` **248 files / 1746
tests**; `apps/agent-runtime` **44 / 577**; `pytest scripts/tests` 7 files all passing;
`traceability` clean over **269** guarded files; lint **0 errors** and 13 pre-existing
warnings; `cargo test --workspace` **267** (217 in `zoc-studio-desktop`).

Measured after Phase 6's durability slice (6.2 + 6.4, 2026-08-12): `apps/frontend`
**259 files / 1817 tests**; `apps/agent-runtime` **45 / 598**, unchanged and re-run rather than
carried forward; `cargo test --workspace` **272** across four binaries (**222** in
`zoc-studio-desktop`, 40 + 5 + 5 elsewhere), the +5 being this slice's settings tests;
`traceability` clean over **276** guarded files; `pnpm check` green through all its stages
(0 errors, the same 13 pre-existing warnings). `pytest scripts/tests` is carried forward — nothing
under `scripts/` was touched. Every delta is an added file or an added test; nothing regressed.

Measured after the registry slice (6.5 + 6.6, 2026-08-12): `apps/frontend` **261 files / 1849
tests**; `apps/agent-runtime` **45 / 598** and `cargo test --workspace` **272** both re-run and
unchanged — neither tree was touched; `traceability` clean over **276**; `pnpm check` green with
**0 errors and 13 warnings**, back to the pre-existing count after the two exported
non-components moved out of `ChatPanelHost` into `composer/voice-input.ts`. The +32 tests are the
two new guards plus four consumer guards; nothing regressed.

Measured after the secrets slice (6.7 + 6.8, 2026-08-12): `apps/frontend` **261 files / 1851
tests**; `cargo test --workspace` **273 passed + 1 ignored** (the ignored one touches the real
keychain and is run explicitly); `apps/agent-runtime` **45 / 598** re-run and unchanged — that tree
was not touched; `.venv/bin/python -m pytest scripts/tests` **80 passed**; `traceability` clean over
**276**; `pnpm check` green with **0 errors and 13 warnings**, the pre-existing count. The +2
frontend tests are UR4.11 and UR4.12; the +1 Rust test is 6.8's guard. Nothing regressed.

Measured after Phase 7 closed (7.6, 2026-08-12): `apps/frontend` **266 files / 1885 tests**;
`traceability` clean over **276** — the two new files live under `src/__tests__/`, which is outside
the guarded trees; `tsc --noEmit` clean, and eslint and Prettier clean on all five touched files.
`apps/agent-runtime`, `cargo test --workspace` and `pytest scripts/tests` are carried forward, not
re-run: 7.6 touched five frontend files and nothing else. The +3 tests are the one new guard.

Measured after Phases 9 and 10 closed (2026-08-15), every gate re-run rather than carried forward:
`apps/frontend` **272 files / 1928 tests**; `apps/agent-runtime` **46 files / 611 tests** (34 + 12
across its two projects); `cargo test --workspace` **288 passed, 0 failed, 1 ignored** (237 in
`zoc-studio-desktop`, 40 hotpath, 6 capability-allowlist, 5 hardware-probe); the `scripts/tests`
pytest suite **92 passed, 1 skipped**; `traceability` clean over **280** guarded files;
`pnpm check` **exit 0** end to end, including `cargo check --workspace`, with 0 errors and the same
13 pre-existing warnings.

Two gate gaps were found while measuring, both of them mine and both now closed. The 9.7 and 10.4
tests carried a `zoc-ui-rebuild` feature header and not the `zoc-agent-chat-rebuild` one that
`scripts/traceability.py` scans for by literal string, so the Python gate was red on two files that
were otherwise complete. And `offline-gate.integration.test.ts` was absent from `agent-runtime`'s
explicit `test:integration` file list, so 10.4's deliverable ran only when invoked by hand — a test
outside the gate is a test that will rot. Neither is a code defect; both are the kind that makes a
green board wrong.

`pnpm build` was read rather than trusted (skills.md §5): `--zoc-measure: 768px`,
`--zoc-font-display`, `font-size:var(--zoc-text-label)` and `max-width:var(--zoc-measure)` are all
in `dist/assets/index-*.css`, and Phase 1's compiled caret rule is still byte-identical — the one
regression a CSS-heavy change could cause without failing a test.

`cargo clippy` and `cargo fmt --check` are **red before this work starts**, on files nobody
here touches. Compare test totals, not gate colour (A8).

## Things a reader should not have to re-derive from the diff

**The chat panel was never missing a markdown renderer.** It was missing CSS.
`react-markdown@10.1.0` is installed, `repair.ts` closes truncated fences mid-stream, and
`highlight.ts` borrows `monaco.editor.colorize`. A reviewer looking for a new dependency in
Phase 1 will not find one and must not add one.

**`--help` is why the MCP bug shipped.** The old smoke test's fast path returns before the
dynamic import, so it was structurally incapable of catching a missing module. The
per-server smoke test is the fix; the `PYTHONPATH` change is only what makes the servers
present to be tested.

**Two existing runtime tests changed in Phase 3 and were not weakened.**
`build-agent.test.ts` asserted `providerMetadata` with `toEqual` on an exact shape;
`durationMs` legitimately joined that shape, so the assertion was **extended**, not
loosened to `toMatchObject` (UR12.4).

**The Review_Tally is correct.** Phase 4 added the missing producer, and did **not** touch the
tally. Anyone tempted to "fix the counter" should read designs §3.5 first — including its recorded
correction about where emission belongs, which is the mutation call and not `propose_plan`.

**Do not `git checkout` in this tree** to undo an experiment — it has destroyed uncommitted
work here. Use `cp` backups (UR12.5).

---

## Phase 1 — Chat typography (UR1) · DONE

- [x] 1. Restore the block typography Preflight removes
  - [x] 1.1 Add the `.zoc-markdown` block to `apps/frontend/src/styles/globals.css`,
        **below** the existing streaming-caret rule at line 527
    - Heading ramp `h1`–`h6` with `margin: 1.5em 0 0.5em`, `font-weight: 600`,
      `line-height: 1.3`, `color: var(--zoc-text)`; sizes `1.4em / 1.25em / 1.1em / 1em`
    - `> :first-child { margin-top: 0 }` and `> :last-child { margin-bottom: 0 }`, so a row
      does not carry leading or trailing whitespace it did not ask for
    - `ul` → `list-style: disc`, `ol` → `list-style: decimal`, both with
      `padding-inline-start: 1.5em`; `li` margin `0.25em`; a nested list gets `margin-top`
      only, because the outer `li` already paid the vertical rhythm; `li::marker` in
      `--zoc-text-faint`
    - `p` margin `0 0 0.75em` — leading and colour already come from the component's inline
      style, so the block does not restate them
    - `table` with `border-collapse: collapse`, full width, `--zoc-text-body`; `th`/`td`
      padding and a `--zoc-border` hairline; `th` on `--zoc-row-bg`, `font-weight: 600`
    - `blockquote` with `border-inline-start: 2px solid var(--zoc-agent)` and
      `--zoc-text-secondary`
    - `hr` on `--zoc-border`; `a` underlined with `text-underline-offset: 2px`; `strong`
      600 on `--zoc-text`; `em` italic
    - **No `display` anywhere in the block** — the caret rule precedes it at equal
      specificity and would lose on source order (designs §1)
    - _Requirements: UR1.1, UR1.2, UR1.3, UR1.4, UR1.5, UR1.6_
  - [x] 1.2 Leave inline `code`, `a` and `img` alone — already handled in
        `MarkdownBody.tsx`'s `components` map, `code` at line 150
    - _Requirements: UR1.5_
  - [x] 1.3 Add `apps/frontend/src/features/chat/__tests__/markdown-typography.test.ts`
    - Parse `globals.css` from disk. A `getComputedStyle` assertion is vacuous here:
      `vitest.config.ts` sets `css: false`, so jsdom holds no stylesheet and every computed
      value is `""` (fact 2)
    - Collect declarations by exact selector match across _all_ rules, not the first rule
      containing the text — `h1` has its own `font-size` and shares margins with the other
      headings, so a first-match reader reports "h1 declares no font-size" while the
      stylesheet plainly does
    - Assert: the heading ramp strictly descends and stays above `1em`; `list-style: disc`
      and `decimal` and an inline-start padding; `border-collapse` and a `th` border; the
      blockquote's `--zoc-agent` rule; every `var(--zoc-*)` in the block resolves to a
      token declared in the same file; and **no rule in the block declares `display`**
    - Carry the literal `Feature: zoc-agent-chat-rebuild` line plus an `R<n>.<m>` id — the
      file is under a guarded tree and `pnpm traceability` fails without it (`skills.md` §1)
    - `[Guard]` Six assertions, all relations rather than pinned pixel values, so a future
      typographic adjustment is a one-file edit
    - _Requirements: UR1.7, UR1.8_
  - [x] 1.4 Mutation-check three ways: flatten `h1` to `1em`; revert `ul` to
        `list-style: none`; add `display: block` to `.zoc-markdown p`. Each must fail
        exactly one assertion. Restore with `cp`, not `git checkout`
    - _Requirements: UR12.1, UR12.5_
  - [x] 1.5 Confirm the rules survive the real build. `pnpm build`, then grep the emitted
        CSS: the app's rules land in `dist/assets/index-*.css`, **not** the largest bundle,
        which is Monaco's `views-*.css`. Verify the compiled caret rule is still
        `[data-zoc-row=answer][data-streaming] .zoc-markdown>p:last-child{display:inline}`
    - _Requirements: UR1.6_

## Phase 2 — Approval retraction (UR2.1) · DONE

- [x] 2. Retract a request when there is nothing left to decide
  - [x] 2.1 Reproduce first. The sentence is minted by the runtime at
        `apps/agent-runtime/src/http/permission-routes.ts:102` with code `run_not_found`,
        so grepping the renderer for what the user can see finds nothing (fact 3)
    - _Requirements: UR2.1.1_
  - [x] 2.2 In `apps/frontend/src/features/chat/permission/PermissionDock.tsx`, branch in
        the decision's `catch` on the envelope's code
    - `run_not_found` or `decision_window_expired` → add the request id to the dock's
      **existing** `expired` set and return. Reusing that set rather than adding a second
      piece of state means the countdown's retraction and this one converge on one code path
      and one rendering, and the store's `pendingApprovalId` is cleared by the effect that
      already watches visibility
    - Any other failure → keep the card, set the failure message, which the assertive live
      region already renders
    - _Requirements: UR2.1.1, UR2.1.2_
  - [x] 2.3 Extend `features/chat/__tests__/permission-dock.test.tsx`: reject with an error
        carrying `envelope.code = "run_not_found"`, then assert both the dock **and** the
        failure region are gone
    - `[Guard]` The existing "says so when the decision could not be sent" test stays and
      keeps the other branch honest, so the two together pin both outcomes
    - _Requirements: UR2.1.1, UR2.1.2_
  - [x] 2.4 Mutation-check: disable the branch, confirm the new test fails
    - _Requirements: UR12.1_

## Phase 3 — The runtime and the build (UR2.2–UR2.5)

- [x] 3.1 `[Build]` Make the MCP servers present in the bundle
  - Add `BUNDLE_PATHS` to `scripts/bundle_sidecar.py` as the single source for both
    PyInstaller's `--paths` and the `PYTHONPATH` of the subprocess it runs in. They were
    conceptually one list and drifted because they were written twice
  - The mechanism, so nobody re-fixes the wrong layer: `launch.py` imports through
    `importlib.import_module`, so static analysis never sees it and `--paths` is irrelevant;
    `--collect-submodules` is the only mechanism, and it imports the package **for real in
    the build interpreter**, where `services/` was absent — returning an empty list and
    exiting 0 (fact 4)
  - `[Guard]` `bundled_mcp_servers()` globs `services/mcp_servers/*.py`, so the directory is
    the source of truth and a module added there but missing from `launch.py:70`'s allowlist
    fails the build
  - _Requirements: UR2.2.1, UR2.2.4_
- [x] 3.2 `[Build]` Replace the smoke test that could not fail
  - Start each server as a real process with stdin at `DEVNULL` and require exit 0. Keep the
    `--help` check as well, but it proves only that the binary runs
  - The oracle was measured both ways: a healthy stdio server reads nothing, shuts down and
    exits 0; a missing module exits 1 with a traceback (designs §3.2)
  - `[Guard]` Verified against the currently-shipped binary: all three servers fail the new
    test, so it catches the defect that shipped
  - _Requirements: UR2.2.2, UR2.2.3_
- [x] 3.3 Settle the completion call (UR2.4)
  - In `apps/agent-runtime/src/agent/build-agent.ts`'s read loop, when a
    `tool-input-available` chunk names `COMPLETION_TOOL`, write a synthetic
    `tool-output-available` for that `toolCallId`
  - It goes **inside the stream**: `streamRun` writes the terminal lifecycle inside the
    stream and `SeqFraming` shuts on it, so a settlement written after the drain is dropped.
    `RunDriver.forceClose` is not the seam — it only runs on the cancel-grace path (fact 5)
  - The justification for that placement is semantic, not convenient: a call with no
    `execute` is complete the moment its input is
  - `[Guard]` `build-agent.test.ts` asserts a settlement exists for the completion call
    **and** that it precedes the terminal `data-zoc-run` part
  - _Requirements: UR2.4.1, UR2.4.2, UR2.4.3_
- [x] 3.4 Measure tool durations (UR2.3)
  - A per-Run `Map<toolCallId, startMs>` filled at `tool-input-available` — the same marker
    `RunDriver` uses for in-flight, so the two agree on when a call started
  - `withToolDuration` merges `providerMetadata.zoc.durationMs` onto the settling chunk
    **after** `codedToolError`, and merges rather than assigns, or the error taxonomy is
    erased. Entries are deleted as they settle. A settlement with no recorded start passes
    through untouched
  - No frontend change: `zocMetaOf` merges result metadata last, so
    `transcript-model.ts:307` picks it up
  - `[Guard]` A test with an advancing injected clock asserts a **positive** duration —
    not an exact figure, which would pin how many times `now()` is called inside the stream
  - _Requirements: UR2.3.1, UR2.3.2, UR2.3.3_
- [x] 3.5 Extend, do not loosen, the two assertions that legitimately changed
  - `build-agent.test.ts`'s two `providerMetadata` `toEqual` assertions gain
    `durationMs: expect.any(Number)`. Converting them to `toMatchObject` would stop them
    guarding `code`, `retryable` and `details`
  - _Requirements: UR12.4_
- [x] 3.6 Mutation-check 3.3 and 3.4: disable the settlement branch; drop the start-time
      recording. Each must fail its own test
  - _Requirements: UR12.1_

## Phase 4 — Diff_Part emission (UR2.5) · DONE

Nothing called `writer.diff()` (`writer.ts:389`, zero callers), so the review path was dead end to
end and `workspace_apply_hunks` was unreachable from review (fact 7, designs §3.5).

**The emission site moved during implementation, and designs §3.5 records why**: `PlanFile` carries
no content, so there is nothing to diff at plan time. The diff text exists exactly once — in
`workspace_apply_hunks`'s input — and that call is the single gated mutation path, so the parts are
emitted inside its `execute` and outside its gate.

- [x] 4. Emit one Diff_Part per file in a mutation call, with ids that survive a re-emission
  - [x] 4.1 The failing test first, and it is the cross-boundary one:
        `features/chat/__tests__/review-round-trip.test.ts` imports the runtime's `diffPartsOf` by
        relative path, so a fixture cannot pass while the two ends disagree. Relative rather than a
        package export because `diff-parts.ts` imports `node:crypto` — legitimate in the runtime,
        a broken renderer bundle if production code ever reached for it
    - _Requirements: UR2.5.1_
  - [x] 4.2 No differ added. The model writes the unified diff and the tool carries it, so the
        producer parses `@@` headers rather than comparing content. `diff@^9` and `patch.rs` remain
        the repo's only differs
    - _Requirements: UR2.5.2_
  - [x] 4.3 `hunkId = sha256(path + oldStart + body).slice(0, 12)`
    - `oldStart` is in the hash and the `@@` header is not. That pairing is the whole design: two
      textually identical hunks in one file stay distinct, and a hunk's id does **not** move when an
      earlier hunk changes size — `newStart` would have
    - `[Guard]` Two assertions, because they fail on different mistakes: same proposal → same id set
      (an ordinal passes this one), and one changed hunk → exactly one changed id (an ordinal fails,
      and so does hashing the header). Plus a property over the new-side start
    - _Requirements: UR2.5.3_
  - [x] 4.4 Emit from the mutation tool, before the gate. `ctx.gated` awaits the decision before
        calling what it wraps, so the emission sits outside the wrapper. `writeDiff` is injected at
        `composition.ts` beside `writePlan`, structurally typed, and optional — the `/v1/tools`
        catalogue route builds a registry with no Run and therefore no writer
    - `[Guard]` The ordering is asserted with a gate that never resolves on its own: the parts exist
      and `applyHunks` has not been called
    - _Requirements: UR2.5.1_
  - [x] 4.5 Round-trip the ids: the tally counts 2 where it counted 0, `applicableHunks` hands back
        the id the runtime minted, and `hunkLines` numbers the emitted patch from the file's own
        line numbers
    - _Requirements: UR2.5.4, UR2.5.7, UR2.5.8_
  - [x] 4.6 Both shapes `hunk-selection.ts` already handles: a hunkless rename arrives as a
        Diff_Part with an empty `hunks` array, and a file whose digest moved counts as stale and as
        nothing else. `stale` is emitted as `false` — not a freshness claim, because the producer
        has not measured the disk; the renderer compares live digests and the apply refuses on a
        mismatch
    - Also corrected here: `hunk-selection.ts`'s `ABSENT_DIGEST` was `"absent"` while the runtime's
      wire value is `"absent:0"`. It had no callers, so nothing was broken — and the first
      `baseDigest === ABSENT_DIGEST` written against it would have been silently false for every
      create
    - _Requirements: UR2.5.5, UR2.5.6_
  - [x] 4.7 `reviewTally` untouched. It was correct about an empty input
    - _Requirements: UR2.5.7_
  - [x] 4.8 Mutation-check: emit after the gate instead of before; replace the content hash with an
        ordinal. The first failed the ordering guard, the second failed both id guards — and passed
        the "same proposal, same ids" one, which is the demonstration that one assertion alone would
        not have caught it
    - _Requirements: UR12.1_
  - [x] 4.9 **Not a producer problem, and not the missing store action it looked like.** Apply is the
        pending write's _approval_ narrowed to the ticked hunks — `workspace_apply_hunks` is the single
        gated mutation path, so a store action with its own route to the filesystem would be a write the
        permission gate never saw. `ChatPanel.handleApply` posts the decision with the selection, the
        transport carries it, and the runtime narrows the call (`registry.ts`'s `narrow`, `gate.ts`'s
        `empty_selection` refusal). The `review` prop stays omitted in `ChatPanelHost`: what it would
        supply is digests and a receipt, not apply
    - **What was actually broken.** The panel read `pendingApprovalId` — the store's _focus_
      bookkeeping — as "which request is pending". `resetForSession` runs on mount **after** the dock's
      effect in the same flush, so a panel mounted on a transcript that already holds an undecided
      request came up with the id cleared and no re-render to restore it: `onApply` was withheld and the
      click did nothing. `ChatPanel` now derives the request from the transcript with the dock's own
      `pendingRequestOf`, which is what `permission-model.ts`'s docstring says that store field is not
      for. The run pill was wrong in the same state for the same reason and is fixed by the same line
    - `[Guard]` `features/chat/__tests__/review-apply.test.tsx` — Apply disabled with nothing ticked,
      one accepted hunk leaving as an approval of the pending request with `scope: "call"`, a hunkless
      rename travelling in `acceptedFiles`, and no Apply at all for a viewer. Its fixture carries the
      `data-zoc-run` part deliberately: `handleDecide` posts to `run.runId`, so a transcript with a
      pending request and no lifecycle part is a state the runtime cannot produce and a panel mounted on
      one drops every decision silently
    - Mutation-checked twice: drop `selection` from the decision payload (both selection assertions
      fail), and restore the store read (both decisions vanish). Restored from a `cp` backup
    - _Requirements: UR2.5.8_

## Phase 5 — First run (UR3) · DONE BAR THE MANUAL WALK

- [x] 5. Replace the frame, keep the machine
  - [x] 5.1 Full-viewport step surface in `features/onboarding/OnboardingWizard.tsx`, with a
        **named** step indicator (designs §4). Five anonymous segments tell the user only
        that there is more
    - The frame is an aside plus one content column: `WizardAside` carries the brand, the six
      **named** steps with a check on the ones behind you, the "Chosen so far" summary, the
      measured hardware line once it exists, and the privacy sentence. The content column is
      `max-w-[720px]`, headed by a `STEP n OF 6` label — so the indicator no longer competes with
      the headline for the top of the frame, which is the canvas's own note on `ob-01`
    - `WIZARD_STEP_LABELS` and `chosenSoFar` are pure and live in `wizard-steps.ts`, so the aside
      is assertable without mounting. The labels are the app's own vocabulary, **not** the
      canvas's: `ob-01` lists Runtime / Model / Workspace / Autonomy / Index in a different order,
      and borrowing those names for these steps would mislabel four of six
    - The six step headlines moved to the display stack through one shared declaration, so the
      serif cannot end up on five of them
    - The aside is hidden below 900px rather than stacked: it restates decisions the user can also
      see in the step that made them, so it is the half worth dropping on a narrow window
    - `[Guard]` `features/onboarding/__tests__/first-run-frame.test.ts` — a label per step and no
      more; the summary is pending before anything is chosen, keeps its row count constant, shows
      the canonical workspace and the derived model name, says which half of a cloud choice is
      missing, and reports telemetry **only** after the step that decides it
    - _Requirements: UR3.1, UR3.2_
  - [x] 5.2 Leave `wizard-steps.ts`'s machine untouched — step order, `canAdvance`,
        `commitWorkspaceStep`, `commitModelStep`, `reduceSidecarWait`
    - `[Guard]` The 19 existing tests in `features/onboarding/__tests__/` pass **unmodified**, and
      so does `src/__tests__/onboarding.test.tsx`'s six-step walkthrough, which asserts every step
      heading and control by accessible name. That walkthrough is what made the reframe safe: it
      fails the moment a heading stops being a heading
    - _Requirements: UR3.3_
  - [x] 5.4a Mutation-check the two new pure functions: report telemetry from step 1; drop a step
        label. Each failed its own assertion; restored with `cp`
    - _Requirements: UR12.1, UR12.5_
  - [x] 5.3 One error region per step (UR2.6 generalised). The banner owning the recovery
        control owns the message; no advance-hint restates it
    - The duplication was the sidecar's: `WaitBanner` rendered `sidecar.reason` **and** owned the
      Retry control, and all three later steps printed the same sentence again as the hint under
      Continue. One "address already in use" line in two regions reads as two problems
    - `advanceHint(sidecar, fallback)` — pure, in `wizard-steps.ts` — returns an _instruction_
      instead. A failed sidecar does disable Continue, so the hint still explains the disable; what
      it no longer does is restate the failure. The step's own refusal ("Pick a model…") is unrelated
      to the sidecar and passes through untouched
    - The model step already had this fix for the _model-load_ failure, with the reasoning in a
      comment. This generalises it rather than inventing a second rule
    - `[Guard]` Three assertions in `first-run-frame.test.ts`: the failed hint does not contain the
      reason and does name Retry, the waiting hint does not contain the banner's detail, and a
      step-local refusal is passed through. Mutation-checked by returning `sidecar.reason` — the old
      behaviour — which fails the first
    - _Requirements: UR3.4_
  - [x] 5.7 Add a Settings action that re-runs first run
    - `firstRunOpen` in the app store, read by `App.tsx` beside the Rust-side gate. One wizard,
      mounted for either reason — and the re-run deliberately does **not** touch `first_run_done`:
      that flag records whether setup ever completed, and clearing it would tell the next boot the
      app had never been set up
    - `[Guard]` `features/settings/__tests__/rerun-first-run.test.tsx` — the control opens the wizard
      through the store, the flag is untouched, and the control is hidden while a settings search is
      active because it is not a setting
    - _Requirements: UR3.9_
  - [x] 5.4 Replace `MODEL_DOWNLOADS` (`wizard-steps.ts:27-47`) with the Model_Catalog
    - `startDownload` → `subscribeDownloadProgress` for inline bytes and ETA via
      `formatBytes` / `formatEta` → `cancelDownload` beside the bar → `resumeDownload` after
      an interruption → register through `lib/model-catalog-register.ts`
    - `features/onboarding/CatalogDownload.tsx` is the one control, used twice: three times on the
      model step (the curated picks) and once on the hardware step (the recommendation). The table
      survived with its third field changed — `url` became `repoId` + `quant`, because the download
      happens in the app now
    - **The filename is resolved, never constructed.** `pickCatalogFile` chooses from what the Hub
      lists: the recommended quant when it exists, else the largest that does not `exceed` the
      machine, and **never** a shard set — `model_catalog_download_start` takes one filename, so the
      first shard of a five-shard Q4_K_M is a fifth of a model and a `LocalModel` pointing at it
    - The listing is fetched on the first press, not on mount: three cards would otherwise spend three
      Hub round trips to render a size the curated line already approximates. The hardware step passes
      `eager`, because there the fit badge is the point of the card
    - `localModelFromDownload` and `quantFromFilename` moved from `Models.tsx` into
      `model-catalog-register.ts`, so Settings and first run cannot name the same download differently
    - `commitModelStep`'s `register-local-model` effect is unchanged, and the seam that makes that work
      is already in `commitModel`: it keeps an existing record with the same id rather than replacing
      it, so the catalog's name and `n_ctx` survive the commit (5.2 holds)
    - _Requirements: UR3.5, UR3.6_
  - [x] 5.5 Make the hardware step's `describeRecommendation` a one-click default, with
        `describeFit` stating the fit in the card
    - **Two defects, not one.** The old control patched `modelPath` with
      `` `${model}.${quantization}.gguf` `` — a filename no repo publishes and no disk holds. That
      satisfied `canAdvance`, so the wizard advanced and registered a `LocalModel` pointing at nothing;
      the failure surfaced minutes later as a model that would not load. And it was gated on
      `modelChoice === "local" && !modelPath`, a pair `canAdvance` makes **unsatisfiable** — reaching
      this step with a local choice requires a non-empty path — so the control never rendered at all
    - The gate is now the path alone, which offers it to exactly the people who need it: the cloud
      choice and the skip. `catalogRepoFor` resolves the repo, and a recommendation the table does not
      know points at Settings rather than guessing a repo id from the model name
    - _Requirements: UR3.7_
  - [x] 5.6 Handle the Catalog_Toggle **off** — the default (A7)
    - Manual `.gguf` picker plus one line naming the setting that enables the catalog. Never
      render a download control that would refuse
    - The toggle is `desktopConfigGet().catalog_enabled`, the same field Settings → Models reads and
      `model_catalog.rs`'s `require_catalog_enabled` enforces — not a second flag. `null` while the
      read is in flight, so no control flashes in and back out
    - `[Guard]` A test per rendering, toggle on and off
    - `[Guard]` `features/onboarding/__tests__/catalog-download.test.tsx` — ten assertions: off renders
      no control, names the setting, keeps the picker, and **asks the Hub nothing**; on renders one per
      pick and still asks nothing until pressed; the start carries the listed filename rather than the
      sharded first entry; the figures come from the shared formatters; cancel and resume reach their
      commands; a `complete` event registers once under the catalog's name and enables Continue; a
      `gated` repo offers no retry
    - Mutation-checked five ways: allow shard sets (the pure test fails), ignore the toggle (the off
      rendering fails), register with `deriveNameFromPath` (the name fails), drop the fit (the badge
      fails), and name a fabricated `.gguf` in the unknown-repo line (that one **passed** at first —
      the branch had no test, so one was added for a recommendation the table does not know)
    - _Requirements: UR3.8_
  - [x] 5.8 Walk it on a fresh profile: catalog on, catalog off, download cancelled mid-way,
        and every optional step skipped
    - Three of the four are automated in 5.6's guard. The fourth needed a real profile, a real
      Hub and a real partial file, and that part is now measured rather than assumed
    - A fresh profile ran: `env -i` with `HOME` and all four `XDG_*` dirs pointed at an empty
      directory, launched from the installed `.deb`. It reached a rendered first-run window with
      no prior config and no crash reports — see 12.2, which is where the defect that pass found
      is written up
    - The real Hub, probed directly on 2026-08-17 for the header shape the resume path depends
      on: the `resolve/main/*.gguf` URL 302s to a CDN that answers `accept-ranges: bytes` with a
      strong `ETag` (the file's sha256) and **no** `Last-Modified`, and a ranged retry answers
      `206` with `content-range: bytes 100-199/807694464` and that same `ETag`. So the live
      resume runs entirely through `resume_decision`'s etag arm and its `Last-Modified` arm is
      dead against this server. `a_matching_etag_appends` is exactly that combination and now
      records where the values came from; mutation-checked by collapsing the etag-equal arm to
      `RestartFromZero`, which fails it
    - Still owed, and it is the click-through: nobody has driven the six steps with a mouse on
      that profile, cancelled a download from the progress row, or watched every optional step
      skip. A guard cannot press a button, and 5.6 asserting the state machine is not the same
      claim
    - _Requirements: UR3.10, UR11.2_
  - [x] 5.9 Landed after all, with the frame: `ContinueConsequence` (`OnboardingWizard.tsx`) draws
        the canvas's per-step "On continue" block above every step's primary action, from the pure
        `continueConsequence(state)` in `wizard-steps.ts`
    - Pure and state-derived for the same reason as `primaryActionLabel` beside it: the receipt cannot
      drift from the action it describes, and every step has one because the switch is exhaustive
    - The disabled-Continue hint still carries the blocking case. This is the non-blocking half —
      what pressing the button _commits_ — which is why the two are separate strings and not one
    - _Requirements: UR3.1_

## Phase 6 — Settings (UR4) · AUDIT DONE, ONE DEAD SECTION FIXED

- [x] 6. Durable, honest, legible
  - [x] 6.1 Audit all 15 nav sections and record, per section, whether it is wired to real
        persisted state. This decides the size of 6.6, so it comes first
    - **Wired to real persisted state (11):** General (registry), Providers (`secureStore`), Models
      and ModelCatalog (`local-models` → Desktop_Core), Mcp, Privacy (telemetry consent), Indexer
      (index config), Permissions (the store's grants), Keybindings (its own override store), Trust
      (the trust store), Profiles (`activeProfileId`)
    - **Read-only surfaces with nothing to persist (3):** AuditLog, Diagnostics, About. Legitimate:
      they report rather than configure
    - **Not wired at all (1): Appearance.** Theme, density and reduce-motion were three `useState`
      values. Density and motion did **nothing**; the theme applied a class and forgot it on reload.
      This is the whole of UR4.8's finding — the size of 6.6 is one section, not fifteen
    - _Requirements: UR4.9_
  - [x] 6.1a Fix the one dead section rather than defer it
    - `ui.reduceMotion` joins the registry **with its consumer**: `useReducedMotion` resolves the
      setting against `prefers-reduced-motion`, and every animated surface in the app already goes
      through that hook. Three values, not a switch — "never reduce" is the only way a user on a
      system that asks for reduced motion can ask for the animation back
    - Theme and density are **removed**, each with the reason in the section: one theme ships and its
      contrast pairs are asserted against those exact values, so a light option would render a
      surface nobody has measured (A1); and density is a spacing system, not a stored value — a
      setting whose only effect is to be saved is the defect being fixed
    - `[Guard]` `features/settings/__tests__/appearance-wired.test.tsx` — eight assertions, and one
      of them matters more than the rest: a `useReducedMotion` probe. Asserting the pure resolver
      proves nothing about whether the hook calls it, and the mutation check confirmed exactly that —
      making the hook ignore the setting left every other assertion green
    - _Requirements: UR4.6, UR4.7, UR4.8_
  - [x] 6.3 Keep the fallback for hosts with no Tauri — and make it real
    - The old guard returned `null` when `localStorage.getItem` was not a function, which is **the
      Vitest environment**: Node 22 exposes a `localStorage` global that is not a `Storage` unless
      the process was started with `--localstorage-file`. So every read resolved to the registry
      default and every write was a silent no-op, and a test that set a value and read it back
      passed while asserting the default. 254 test files had been resolving settings that could not
      be set
    - The fallback is now an in-memory `ScopeStore` behind a backend seam (designs §5's
      Settings_Store), so the pure resolution above it never learns which backend answered
    - `[Guard]` A round-trip through both scopes, including workspace-over-user precedence, which is
      unassertable without a working store. Mutation-checked by making the in-memory read return
      `{}` — the old behaviour — which fails it
    - _Requirements: UR4.5_
  - [x] 6.2 `[Rust]` Move persistence to disk (designs §5)
    - Swap only the storage adapter behind `lib/settings.ts`. The registry shape, the
      `default < user < workspace` resolution and the pub/sub stay byte-for-byte
    - User scope → application config dir; workspace scope → `.zoc/settings.json`, so the
      Rust side can read it. Whole-file debounced writes, mirroring `local-models.ts`
    - The seam 6.3 added is where this attaches: a third backend beside the web-storage and
      in-memory ones. `DesktopConfig` already carries `local_models` as an opaque blob written only
      by its own command pair, which is the convention a `settings_user` field should follow
    - **Not** a third `ScopeStore` backend in the end. `getSetting` is called from render and
      `applyEffectiveSettings` runs before the first frame, so the store has to stay synchronous
      and `invoke` is async. So the arrangement is `local-models.ts`'s, not a fourth invention:
      the cache answers _now_, disk is what is _true_, and `hydrateSettings()` reconciles the two
      at boot with disk winning. That is also the only shape in which 6.4's "survives a cleared
      `localStorage`" is a claim about this code rather than about the browser
    - One command pair (`settings_scope_get` / `_set`) taking a `scope`, not four commands: the
      renderer's operation is identical for both scopes, and _which_ store answers — a field in
      `desktop.json` vs `<root>/.zoc/settings.json` — is deliberately the Rust side's business
    - `desktop_config_set` now carries `settings_user` across the same way it carries
      `local_models`, so a stale renderer config write cannot erase the other owner's field
    - A cache-only scope is written **up** to disk rather than discarded, and a `null` from
      Desktop_Core (a failed call) is distinguished from an empty file (no overrides). Treating
      the two alike would blank every setting on a transient IPC error
    - Found on the way, and fixed: `hydrateLocalModels()` had **no production caller at all**.
      `desktop.json`'s model list was write-only, so a cleared `localStorage` lost the list while
      the durable copy sat on disk unread. Same defect class as this task, one line from the fix
    - Introduced by this task and fixed with it: once the workspace scope is a file _inside_ the
      project, opening another project matters. `settings_scope_set` resolves that path from
      Desktop*Core's current root, so `store.setWorkspaceRoot` now drains pending writes **before**
      re-pointing it — a debounced write in flight would otherwise land in the project being
      opened — and then `reloadWorkspaceScope()` re-reads. That is deliberately **not** boot's
      hydration: boot migrates a cache-only scope \_up* to disk, which here would write the previous
      project's overrides into the new project's file and leave a closed project overriding the
      user scope for ever. Guarded in `store.test.ts` (call order + the new file winning) and in
      the durability suite (empty file clears, nothing written up); both mutation-checked
    - _Requirements: UR4.1, UR4.3, UR4.4_
  - [x] 6.4 `[Guard]` Prove durability honestly: a value survives a simulated restart **and**
        a cleared `localStorage`
    - `lib/__tests__/settings-durability.test.ts` — seven claims. A "restart" is
      `vi.resetModules()` plus a fresh `localStorage`, because the module-scope cache is the one
      thing a same-module test cannot exercise: every read after a `setSetting` in a live module
      answers from memory whether or not anything reached disk. That is precisely how the old
      system's "it persisted" and "the browser happened to keep it" were the same observation
    - Beyond the round-trip: `effectiveSource` per scope survives too (a scope hydrated into the
      wrong one reads back correctly while pointing the user at the wrong control); `resetSetting`
      falls back to the _disk_ user value; `hydrateSettings()` returns `true` then `false` so boot
      re-applies only when it mattered; a burst coalesces to one write per scope carrying only the
      sanitized value; nothing is scheduled outside the desktop shell
    - Split across the two languages on purpose. The file layout, the read-modify-write and the
      `.zoc/settings.json` path are claims about a filesystem, asserted in `workspace.rs`
      (`user_settings_round_trip_…`, `workspace_settings_live_in_the_project_…`) where there is a
      real one. Mocking them in Vitest would only assert the mock
    - Mutation-checked, five mutations, all caught: disk not seeding the cache (3 tests), `null`
      treated as empty (1), no debounce coalescing (1), no `isTauri` gate (1), no migrate-up (1)
    - _Requirements: UR4.1, UR4.2_
  - [x] 6.5 Render every section generically from the registry — label, description, setting
        id, right-aligned control, grouped into cards by category (designs §5)
    - A hand-built section that bypasses the registry is how a control comes to exist with
      nothing behind it. Do not add one
    - `General.tsx` already rendered this way, so the deliverable is the rule made unbreakable
      rather than new UI: `features/settings/__tests__/registry-driven.test.tsx`, six claims.
      Every spec's label, description and **key** renders (the key is what a user searches for
      and what a bug report quotes); the control count per type equals the registry count per
      type, so a hand-built seventh control breaks a count in one direction and a spec the
      renderer skipped breaks the same count in the other; a number spec's `min`/`max` reach the
      input rather than being validated after the fact; each category card holds its own rows and
      only those; the scope tab decides which scope a write lands in, and the source badge and its
      reset control follow the effective value
    - Interaction is asserted through the switch and the number input. Radix's `Select` needs
      `PointerEvent` methods jsdom does not implement to open a listbox, and `type: "enum"` →
      combobox is a claim about the _control_, which the count above already carries
    - Mutation-checked, five mutations, all caught. The trap worth recording: Radix `Tabs`
      selects on `mouseDown`, not `click`, so `fireEvent.click` on a tab leaves the scope where it
      was and the rest of the test passes against the wrong scope
    - _Requirements: UR4.6, UR4.7_
  - [x] 6.6 Grow the registry only alongside the code that reads each new setting. A section
        with nothing wired says so plainly
    - The audit found **two entries with a control, a durable value and no reader**:
      `editor.fontSize`, while `MonacoView` handed Monaco a literal `13`; and
      `agent.reasoningEffort`, whose only mention was `features/agent/Composer.tsx` — a module
      26.1 orphaned and nothing imports. Both wired rather than struck, unlike `ui.theme` and
      `ui.density` in 6.1a: R17.3 says reasoning effort persists, and the live Effort dial in
      `features/chat/store.ts` was memory-only, so one wire fixed a defect at each end.
      `fast | balanced | thorough` ↔ `low | medium | high` 1:1, which is the only mapping either
      three-step list admits
    - `agent.transcriptionBackend` was read but only inside `ChatPanelHost`'s body. Its two
      functions moved to `composer/voice-input.ts` — the module that already owns the backend —
      because an exported non-component in a component module costs fast refresh, and the gate's
      warning count is the thing that notices
    - `[Guard]` `features/settings/__tests__/registry-has-readers.test.ts`. The scan half proves
      only that some non-test source _mentions_ the key, resolving indirections (`REDUCE_MOTION_KEY`,
      and exported non-`set*` accessors whose body reads the key — a writer must not satisfy a
      reader claim). **That half is a floor and would have caught neither defect above**: a store
      field nobody consumes is a mention, and so is a dead file. A mutation run proved it — both
      defects re-introduced, all ten tests still green
    - So the load-bearing half is a `PROVEN_BY` table: every key names the test that asserts its
      value has an _effect_, and the named file must mention the key. A new registry entry cannot
      be added without a line, and the line cannot be written until the consumer and its test
      exist. That is this task's rule mechanised
    - The four consumer guards the table now points at: `editor.fontSize` reaches Monaco's
      `options` (`__tests__/monaco-view.test.tsx`, through the existing `@monaco-editor/react`
      mock, asserting a non-default 21 so a literal cannot produce it); every editor toggle
      resolves, not just the first (`__tests__/store.test.ts`); the Effort dial writes the setting
      on all three steps and reads it back on a reload _and_ a Session switch
      (`features/chat/__tests__/store.test.ts`); the transcription setting selects the backend, and
      no backend exists where the renderer has no `SpeechRecognition`
      (`features/chat/__tests__/voice-input.test.tsx`)
    - Mutation-checked, six mutations, all caught: `fontSize` back to a literal, effort back to
      memory-only (3 tests), the voice backend ignoring its setting, the voice backend reading a
      different key, `applyEffectiveSettings` dropping `stickyScroll`, and — against the guard
      itself — a key with no table line, and a line pointing at a file that never mentions it
    - Recorded rather than tested: `editorFontSize()` in `lib/store.ts` is a narrowing site, not a
      validator. `sanitizeScope` coerces every stored value against its spec on both read and
      write, so the `13` fallback is unreachable by any path a setting can take
    - _Requirements: UR4.8, UR4.9_
  - [x] 6.7 `[Rust]` `[Security-relevant]` Diagnose the secrets tier (designs §5)
    - Ordered: does the durability probe report failure as designed; is vault creation
      attempted; does it succeed; is the tier ordering what `secrets.rs` documents
    - **No new crypto and no new store.** The three-tier vault exists and is
      security-reviewed; the banner is the probe telling the truth (fact 10)
    - **The answer was one line of `Cargo.toml`, and no line of `secrets.rs`.** `keyring` 3
      declares **no `default` feature**, so `keyring = "3"` compiled _no_ credential store and
      `keyring::default` resolved to the crate's own **mock** — on Linux, macOS and Windows
      alike (`src/lib.rs` has five `pub use mock as default`). `MockCredentialBuilder::build`
      hands back a fresh empty credential per handle (`CredentialPersistence::EntryOnly`, "no
      persistence other than in the entry itself"), so `SystemKeyStore::set` wrote into one
      handle's cell and `SystemKeyStore::get` — a _fresh_ handle by design, "the crux of the
      durability probe" — read `NoEntry`
    - **1. The probe reported failure as designed, and was right.** Nothing was persisted. It
      was reporting on the mock, not on the OS: `Ok(None)` → `KeychainError::Vanished` → "The
      system keychain accepted the key but did not keep it", on every launch and every platform
    - **2. Vault creation was never attempted.** `probe_backend` never reaches `write_vault`:
      after the canary fails it calls `resolve_master`, which stores the master secret through
      the _same_ `keychain_set_verified`, fails identically, and returns `VaultError::NoMaster`
    - **3. So it could not succeed** — confirmed on disk rather than inferred: `~/.zoc-studio/`
      holds nine entries and no `secrets.vault`, and is still mode 755, because
      `ensure_dir_owner_only` runs on the tier-2 write that never happened
    - **4. The tier ordering is exactly what the module documents**, and is not the bug. Tier 2's
      documented condition — "tier 1 present but not durable" — genuinely requires tier 1 to hold
      _one_ entry durably, the master secret, so a **total** tier-1 failure correctly skips to
      tier 3. The mismatch was between the module and the machine: three secret services are
      running here (`gnome-keyring-d` owns `org.freedesktop.secrets`, beside `ksecretd` and
      `kwalletd6`), so "there is no secret service at all" was false while the app acted on it
    - **Why 272 green Rust tests could not see it:** all 22 secrets tests inject a `KeyStore`.
      Nothing in the tree ever constructed `SystemKeyStore`, so the one component with a
      compile-time dependency on a feature flag was the one component under no test
    - Fixed by naming the features on the existing dependency — no new crypto, no new store,
      `secrets.rs` logic untouched: `apple-native`, `windows-native`, `sync-secret-service`,
      `crypto-rust`. `linux-native` is deliberately **excluded**: keyutils reports
      `UntilReboot`, and a session keyring wiped at logout is the exact failure the probe was
      written for. `sync-secret-service` over `async-secret-service` because `SecretVault::system()`
      runs in `run()` before the Tauri event loop, and keyring's async store blocks on a runtime
      from inside whatever runtime it is called on
    - Confirmed live against this machine's keychain, not just by construction:
      `keychain_is_durable_on_this_machine` (`#[ignore]`) round-trips a verified write through the
      real `SystemKeyStore` and passes. `#[ignore]` rather than a `DBUS_SESSION_BUS_ADDRESS` sniff
      because a test that returns early on a headless box reports "ok" while asserting nothing
    - _Requirements: UR4.10_
  - [x] 6.8 Make the banner name the active tier and the one action that would improve it,
        and disappear when a durable tier is reached. A banner that never goes away is
        furniture
    - `[Guard]` A saved key survives an application restart —
      `the_build_has_a_credential_store_that_survives_a_restart` asserts
      `keyring::default::default_credential_builder().persistence()` is `UntilDelete`. That is the
      claim itself and it needs no live secret service: `EntryOnly` is the mock, `ProcessOnly` is a
      process-lifetime store, and `UntilReboot` is keyutils' session keyring. Only `UntilDelete`
      means the key is there after a restart
    - **The banner disappearing is 6.7's fix, not a rendering change.** It was never furniture; it
      was a true report of a real defect. What the strip lacked was the other two thirds of UR4.11
    - `DegradedSecretsStrip` now carries three separately addressable parts: the tier
      (`data-zoc-secret-tier`, stated as the consequence — "Keys are held in memory only." —
      rather than as a number), Desktop_Core's cause as given, and the action
      (`data-zoc-secret-action`, "Unlock or install your system keychain, then restart Zoc AI.")
    - One action on every platform because every platform's answer is the same, and **no retry
      control**: tier 2's master secret lives in the keychain that just failed, so nothing the app
      can do from here changes the answer, and a button that re-probes an unavailable service is
      UR4.9's defect wearing a different hat
    - Removed a duplicated sentence rather than adding one: the Rust `reason` for tier 3 already
      ends "…so saved keys are cleared when the app exits", and the strip was appending "Keys are
      held in memory for this session only." after it
    - UR4.12's gate stays `degraded`, which is Desktop_Core's own word for "this tier is not
      durable", so **tier 2 renders nothing** — the encrypted app-local vault keeps keys across a
      restart. Nothing asserted that before; the suite's only absence case was tier 1
    - Mutations, each caught by the named test: the action clause deleted (UR4.11), the tier text
      blanked (UR4.11 _and_ 22.8's consequence test), the gate loosened to
      `backend === "keychain"` so tier 2 shows a banner (UR4.12), the `keyring` features reverted
      to `"3"` (the guard), and `features = ["linux-native"]` — a keyutils session keyring, which
      the guard also refuses
    - Recorded rather than fixed: **`secrets://status` has no renderer listener.** `lib.rs` emits
      it and `ChatPanel` instead re-reads `secret_backend_status` on mount and on
      `subscribeSecrets`, the renderer-local write pub/sub. Every observable case is covered by
      those two — boot, and the write that escalates a tier — because no path changes the tier
      without a renderer write. Wiring a listener would add code with no observable change; it is
      the mirror of UR4.9 and worth knowing, not worth building
    - _Requirements: UR4.11, UR4.12_

## Phase 7 — Overlay_Editor and Extensions (UR5)

- [x] 7. Peek without rearranging, and stop underselling the plugin host
  - [x] 7.1 Overlay host over `components/ui/dialog.tsx`, mounting the **existing** editor
        component from `features/editor/` (designs §6)
    - `[Guard]` Assert the built chunk count and the Monaco chunk sizes do not grow. Monaco
      is already the heaviest thing in the bundle; two instances also give two sources of
      truth for one dirty buffer
    - **The guard is split, because one half cannot see the other's failure.** A second
      `MonacoView` mount adds **no** chunks — Vite reuses the ones that exist — so a size gate
      passes it; a static import of a chunk that used to be dynamic moves megabytes into the
      entry chunk and adds no importer. So: `src/__tests__/monaco-single-stack.test.ts` pins the
      exact set of modules allowed to name the editor stack (an **upper bound**, so an orphan
      importer breaks it rather than satisfying it — the trap `registry-has-readers` fell into),
      and `scripts/check_bundle.py` pins chunk count, entry bytes and each Monaco chunk against
      `apps/frontend/bundle-baseline.json`
    - Recorded before the change and re-measured after: **50 chunks either way, Monaco
      6,931,387 B to the byte**, entry 1,545,228 → 1,556,532 B (+0.73%, inside the 2% allowance
      and all of it Phase 4–6 app code). The baseline is deliberately still the pre-7.1 build
    - Not a vitest test: `make check` runs no build, so a `dist/` assertion would either skip
      (green while asserting nothing) or fail on every clean checkout. It hangs off `make build`
      and `make bundle-check`, following `verify_zip.py`. A missing `dist/` is exit 2, not a pass
    - `peekPath` is a **path**, and the peeked file is loaded into `openFiles` like any other, so
      the overlay and a tab of the same file share one buffer and one `dirty` flag. Rejected:
      save/restoring `mainView` around `openFile` (relies on batching to avoid an intermediate
      paint) and a peek-local buffer (recreates the defect UR5.2 names). `peekFile` and
      `openFile` differ only in the two lines that move the user, over a shared `readOpenFile`
    - Expand is `openFile` on a loaded path plus `closePeek` — no second code path, and the
      overlay stops covering the file it just switched to
    - Invoked from the Explorer's file context menu ("Peek"), which closes first: it is a
      fixed-position layer with its own outside-mousedown and Escape listeners, and left open
      under the overlay both would fire for input belonging to the peek. One real invoker, so
      the host is not an orphan
    - Mutations, each caught: peek also setting `activeFile`/`mainView`; `MonacoView` handed
      `{...file}` instead of the entry (identity, not deep equality, is the assertion); close
      dropping the buffer; expand leaving the overlay open; the dirty dot removed; the
      already-open branch bypassed. And on the gates: the entry-chunk check dropped, the count
      check dropped, per-stem sizes assigned instead of summed, no-build turned into a pass, a
      vanished baseline stem ignored, tolerance widened to 100%, an unlisted module importing
      Monaco, the overlay growing its own editor, and the walker pointed at a tree with none
    - The summing test asserts on `measure` rather than through `run`: two files where there was
      one also grows the chunk count, so the exit code failed either way and the test passed
      with the summing removed. Found by mutation, not by review
    - Fixed on the way: `run --update` crashed on a `--baseline` outside the repo
      (`relative_to`), and the peek dialog had no accessible description (Radix warned; it now
      carries an sr-only one naming the path and that the buffer is shared)
    - _Requirements: UR5.1, UR5.2_
  - [x] 7.2 Focus trapped while open, `Escape` closes, focus returns to the invoker.
        Follow `features/chat/__tests__/focus-trapping.property.test.tsx` rather than
        reinventing it
    - `[Guard]` `features/editor/__tests__/overlay-focus.test.tsx`, 4 tests. It borrows both of
      the reference file's decisions: assert **modality** (`document.body.style.pointerEvents`),
      not a Tab walk, because jsdom implements no native Tab traversal and a Tab-walking test
      passes whether the layer traps or not; and dismiss with **Escape**, the path that matters
      for a keyboard user and the one jsdom models faithfully
    - **The restore was broken in every dialog in the app, not just the peek.** A modal
      `Dialog.Content` returns focus to its `DialogTrigger`; almost nothing here has one — they
      open from state. Radix's handler still `preventDefault()`s, which switches `FocusScope`'s
      own restore off, and then focuses `null`: Escape left the user on `<body>`. Fixed once in
      `components/ui/dialog.tsx` (capture `document.activeElement` in `onOpenAutoFocus`, which
      fires _before_ focus moves in, and refocus it in `onCloseAutoFocus`) rather than in each
      caller, so the delete-confirm and rename dialogs are repaired by the same four lines. A
      caller that `preventDefault()`s keeps its own restore
    - The second half opens the peek **the way a user does** — right-click a row, click "Peek" —
      because "returns focus to the invoker" is where a dialog test lies most easily: with a
      stand-in `<button>` in the harness the assertion is trivially true while the real app
      strands the user, since the real invoker is a menu item that has unmounted by then. That is
      what the two lines in `FileTree` are for: focus the row on right-click, and let no menu item
      take focus from it on mousedown
    - Two jsdom facts the file documents rather than works around. Radix restores focus from a
      `setTimeout(…, 0)` in `FocusScope`'s cleanup, so the flush has to be a **macrotask** — the
      reference file's `await Promise.resolve()` reads `<body>` and reports a stranded focus that
      is about to be corrected. And `useVirtualizer` renders **no rows at all** here: jsdom reports
      every `offsetHeight` as 0 and the setup's `ResizeObserver` shim never reports a size, so
      `virtual-core` returns a `null` range for a zero-height scroller. Sizing `HTMLElement`
      keeps the real virtualiser in the test instead of mocking it out
    - Mutations, each caught: the row not taking focus on right-click; the menu item's mousedown
      cancellation removed; the dialog not refocusing the invoker; the dialog capturing nothing on
      open; the peek opened `modal={false}`
    - The mousedown guard needed a **fourth** test, and an honest one. jsdom moves focus on no
      mousedown at all, so removing the cancellation kept all three focus tests green — the
      `activeElement` assertion could not fail. The new test pins the cancellation itself
      (`fireEvent.mouseDown(item) === false`), which is what jsdom models, with the focus
      consequence marked `ponytail:` for a browser-driven test
    - _Requirements: UR5.3_
  - [x] 7.3 Do not discard unsaved changes silently on close
    - **Nothing is discarded, so a confirmation would be a lie.** The buffer _is_ the `openFiles`
      entry: closing the overlay stops showing it and changes nothing else, and 7.1's
      "keeps the buffer on close" test already pins that. What was actually silent is the other
      half — the tab strip holding those edits sits behind whichever view the peek floats over, and
      from chat it is not on screen at all, so the edits appear to evaporate. A "discard your
      changes?" prompt would ask about a loss that does not happen; the fix is to say where they went
    - `[Guard]` Four tests in `features/editor/__tests__/overlay-editor.test.tsx` under a task 7.3
      describe: the notice names the file and carries an "Open" action that really lands the user on
      it (`activeFile`, `mainView`); Escape says the same thing, since it is the dismissal a keyboard
      user takes and it is a different code path from the ✕; a clean peek says nothing; and **expand
      says nothing**, because it puts the user on the file — a notice there would be furniture, and
      the next real one would go unread
    - Mutations, each caught: ✕ wired to `closePeek` instead of `dismiss`; `onOpenChange` wired to
      `closePeek` (Escape route only — this is why the two routes are asserted separately); the
      `file.dirty` condition dropped so every close notifies; expand routed through `dismiss`; the
      toast's `action` removed, leaving a notice pointing at a surface the user cannot reach from it
    - `toast` is mocked in that suite, and the header says why: sonner renders into a `<Toaster>` no
      test here mounts, so a DOM assertion would be asserting the absence of a provider
    - _Requirements: UR5.4_
  - [x] 7.4 Extensions presentation: version badge, enable/disable, uninstall, host logs —
        operations the host already performs
    - **All four were already on screen, and none of them was guarded.** `lib/plugins.ts` installs,
      persists, enables, disables, uninstalls and keeps a 200-entry log, and `plugins.test.ts` covers
      the host thoroughly — but nothing touched `sections/Extensions.tsx`, so the one claim UR5.5
      makes (the section presents those operations) rested on review. Task 6.1's audit found a
      section whose controls were held in `useState` and did nothing, which is why "the control is on
      screen" is not the assertion here
    - `[Guard]` `features/settings/__tests__/extensions-presentation.test.tsx`, 7 tests. Each one
      goes through the rendered control and reads the **host** afterwards; the enablement test reads
      it again after `__resetPluginHostForTests()`, because a value that survives the in-memory list
      being discarded is one that was actually written down — the difference between a switch and a
      decoration
    - Three presentation defects fixed, each a thing the surface got wrong about work the host does
      right. **The log showed the oldest lines**: entries are appended and the scroller holds about
      fourteen rows, so after any activity the user was reading the first fourteen of up to two
      hundred and never the line describing what just happened — newest first, over a copy, since
      `getPluginLogs()` returns the host's live array. **Uninstall could not be undone**: for a
      pasted manifest the only copy is the record being removed, so one click on a trash icon was
      unrecoverable — it now offers the manifest back through `installPlugin`, with the enablement it
      was removed with, because a fresh install defaults to enabled. **A disabled plugin was drawn at
      `opacity-60`**, which takes every string on the card below the contrast its own tokens are
      audited at (UR5.7); the switch already carries the state, and a chip now says it in words
    - The version became a real badge, and five sub-scale sizes (`text-[9px]`, `text-[10px]`,
      `text-[11px]`) went to `--zoc-text-label`. The file joined `src/__tests__/brand-literals.test.ts`'s
      guarded list, so the surface cannot drift back (UR6.5)
    - Mutations, each caught: the version badge removed; the section's `subscribePlugins` dropped, so
      the badge stops following the host; the switch not calling `setPluginEnabled`; `opacity-60`
      restored; uninstall with no notice; the undo forgetting the enablement; the log left
      oldest-first; and the undo dropping the plugin's `code`, which would hand back metadata no
      worker can activate
    - _Requirements: UR5.5_
  - [x] 7.5 Surface per-contribution-point activation. `lib/plugins.ts:231` already logs a
        rejected undeclared or inactive command registration, so the data exists as a log
        line and needs to become state
    - **The card was an inventory of features, not a report on activation.** It showed a "1 commands
      1 views" count badge and a comma-separated list of titles, and the strip under the header said
      "views remain available" — while a command is live only if a worker registered a handler for it,
      and `activeContributedViews()` has **no caller in the app at all**. Tasks, themes, languages and
      snippets have no consumer either: the host parses and persists five contribution points that
      nothing reads
    - The rejection condition became `commandBlocker`, the host's one admission rule, and
      `registerPluginCommand` now refuses on it rather than on an inline copy. `contributionStatuses`
      reports the same function, so a chip cannot claim a command the host would reject, and cannot
      invent a reason the host does not act on. The log line carries the reason too, so the log a user
      pastes into an issue and the surface they are looking at say the same words
    - Each card lists every declared contribution with an Active/Inactive chip and the reason:
      "registered by its worker", "the plugin is switched off", "the plugin failed to activate",
      "metadata only — no worker code was installed", "declared, but no worker handler registered
      it", or — for the other five points — "nothing in the app reads this contribution point yet".
      The count badge and the title lists are gone; they said less and implied more
    - `[Guard]` Five more tests in `features/settings/__tests__/extensions-presentation.test.tsx`
      (12 in the file). They drive the host through each transition and read the chips: declared but
      unregistered, then Active after `registerPluginCommand`; switched off; errored; installed with
      no worker code; the three declared points each getting a row; and the log line carrying the
      chip's own words
    - `contributionStatuses` is called on every render, not memoised — worker registrations are not
      part of the plugin record, so there is no dependency that changes when a handler appears
    - Mutations, each caught: the chip hard-coded to Active; the inert points dropped from the
      report; each of the blocker's three conditions removed in turn; `active` computed without the
      worker registration, which is the exact defect UR5.6 names; and the reason dropped from the log
      line
    - _Requirements: UR5.6_
  - [x] 7.6 Run the contrast property over every new token pair. The property in
        `features/chat/__tests__/tokens.property.test.ts` already loops the pair table and holds
        every row to 4.5:1 or 3:1 — so "run it over the new pairs" is really two jobs: put the
        new pairs in the table, and stop the table from being able to omit one
    - **The table was still the Chat_Surface's.** It had **no pair on `--zoc-elev-1` at all**, a
      background the peek's title bar and the chat home's suggestion cards both put text on; none of
      the three text tiers the first-run aside puts on `--zoc-panel`; and no text pair for
      `--zoc-ember`, `--zoc-success` or `--zoc-error` on `--zoc-bg`, though first run writes
      "Imported 3 session(s)", "fits comfortably" and "will not fit" in exactly those colours. So
      UR5.7's pairs existed on screen and the property was passing over them
    - Fourteen rows added and two roles upgraded (36 pairs, was 22). `--zoc-success` and
      `--zoc-error` on `--zoc-bg` moved from `boundary` to `body-text`, because they carry the line
      of text beside the glyph, not just the glyph — 10.96:1 and 6.98:1, so the stricter reading
      costs nothing. Its docstring now says the table is the app's, not the chat surface's; the file
      stays under `features/chat/` because the property that measures it does, and moving both would
      be a rename for its own sake
    - **One pair genuinely failed: `--zoc-text-faint` as text.** 4.00:1 on `--zoc-bg` and 3.83:1 on
      `--zoc-panel`, at eight sites in the first-run aside — the step list, "Step 2 of 6", the
      settled-choice rows, the machine summary and the footer. Fixed at the use sites rather than by
      lifting the token, because faint is designed as a non-text tier and both `tokens.ts` and the
      chat surface's own rows had already made that call. The aside keeps three tiers: the active
      step `--zoc-text`, done steps `--zoc-text-secondary`, pending `--zoc-text-muted`, with the tick
      in a done disc telling the two apart without relying on shade
    - `[Guard]` `src/__tests__/surface-contrast.test.ts`, 3 tests. A table can be complete and still
      not be _about_ the surfaces, so this reads the nine rebuilt files off disk and fails on any
      `--zoc-*` colour they draw that no pair measures; refuses `--zoc-text-faint` anywhere in a
      first-run colour position; and recomputes the browser-preview warning strip, whose background
      is a `color-mix` rather than a token, **at the percentage the file declares** — mixed in linear
      light, which is the conservative reading of oklab for a light wash on a dark base (4.87:1 here
      against 7.5:1 there). Read from disk for the reason `brand-literals.test.ts` gives:
      `vitest.config.ts` sets `css: false`, so a `getComputedStyle` check would compare `""` against
      `""` and pass for every violation for ever
    - The check is token-level, not pairing-level, and the docstring says so rather than implying
      more: a background arrives from an ancestor element, usually in another file, so static
      analysis cannot resolve which foreground meets which. The pairing stays a declared fact whose
      `usage` string names the surface, which is what makes a stale row findable
    - The guarded list moved to `src/__tests__/rebuilt-surfaces.ts` and both disk-reading guards
      import it. Two copies of one list is one list plus a way for the second guard to stop covering
      a surface someone added to the first
    - Mutations, each caught: every `--zoc-elev-1` row repointed at `--zoc-elev-2`, which names
      `EmptyState.tsx` and `OverlayEditor.tsx` and is the pre-7.6 state, so the guard would have
      failed before this task; one wizard site put back to faint; the strip's tint moved 10% → 30%
      (2.62:1) and, earlier and by accident, matched against the strip's 40% _border_ instead of its
      background (2.13:1), which is why the regex is anchored on `backgroundColor`; a real file with
      hex in it added to the shared list; and one list entry made stale, which fails both suites
    - Out of scope and stated rather than quietly fixed: the ~60 W1 chat-surface sites that also use
      faint for metadata text (UR5.7 covers UR3–UR5), and the shadcn HSL palette, which every older
      surface draws too and is UR6's subject — `--muted-foreground` on `--card` measures ≈7.4:1 in
      any case
    - _Requirements: UR5.7_

## Phase 8 — Brand pass (UR6) · DONE, AND THE GREPS ARE TESTS NOW

The phase most likely to be declared done without being done, because "applied consistently"
has no compiler. So every task here is mechanical and greppable — and 8.2–8.4 are no longer a
grep someone runs once. `src/__tests__/brand-literals.test.ts` reads the guarded surfaces off
disk on every `pnpm test`, and 8.6's `src/__tests__/vocabulary.test.ts` does the same for the
glossary.

- [x] 8. One product, not four screens
  - [x] 8.1 Place the Zoc mark on the first-run surface, the chat home and the Assistant header,
        at sizes from the mark's own set
    - `ZocMark` at 24px in the first-run aside, 40px on the chat home, 24px in the chat header.
      About is unchanged and still carries it
    - _Requirements: UR6.1, UR6.2_
  - [x] 8.2 `[Guard]` No colour literal in a guarded surface — hex or `rgb(`
    - `hsl(var(--token))` and `color-mix(in oklab, var(--zoc-…))` pass, because both resolve a
      token. The wizard's amber warning strip and its two emerald status lines became
      `--zoc-ember` and `--zoc-success`, which is what those two tokens already mean
    - _Requirements: UR6.3, UR6.4_
  - [x] 8.3 `[Guard]` Every type size comes from the scale
    - The wizard carried 19 ad-hoc sizes across four literals (`text-[10.5px]`, `[11px]`,
      `[11.5px]`, `[12px]`); they collapse onto `--zoc-text-label` and `--zoc-text-meta`. Two
      sub-scale sizes are allowlisted **with their reason in the test**: numerals inside a disc
      smaller than the smallest scale step, and a mono shortcut cluster in a tooltip
    - The guard caught two violations in the Appearance section written minutes earlier, which is
      the argument for it being a test rather than a review
    - _Requirements: UR6.5_
  - [x] 8.4 `[Guard]` No local `transition:` or radius literal in a guarded surface
    - _Requirements: UR6.6, UR6.7_
  - [x] 8.4a Mutation-check the guard: put `#0b0e14` and `text-[13px]` back into `AssistantView`.
        Both were named with file and line; restored
    - The guard's own staleness is covered too — a renamed file would leave an entry pointing at
      nothing and the guard would pass over an empty set for ever
    - _Requirements: UR12.1_
  - [x] 8.5 Audit primary-action labels: where an action has a magnitude — a size, a count,
        a destination — the label carries it. "Download … · 4.7 GB", not "Continue"
    - Already carried before the audit: the wizard's `primaryActionLabel`/`continueConsequence`
      (`Open proj`, `Load Qwen2.5-Coder-7B-Instruct (Q4_K_M)`, `Save the OpenAI key`, `Finish setup`),
      the Extensions install button, and `PermissionRow`
    - Two gaps closed, and both were one gap: first run and Settings each built the download label
      from their own inline template, so the same file offered `Download` on one surface and
      `Download · 4.7 GB` on the other. One `downloadActionLabel(sizeBytes)` in `lib/model-catalog.ts`
      now serves both, beside `formatBytes` it already used
    - `Footer`'s `nextLabel` is required with no `"Continue"` default: a default is how a step added
      later gets a bare verb without anyone deciding it should have one
    - **Left undone deliberately:** `DeletableModel`'s "Delete" carries no magnitude. `LocalModel` has
      no size field and `deleteWeights` returns the freed bytes only _after_ deleting, so the number
      the label would need does not exist on the renderer at draw time. Stating a size there means
      stat-ing every registered model on mount
    - _Requirements: UR6.8_
  - [x] 8.6 Audit vocabulary against the glossary. A workspace is not a project on the next
        screen
    - `[Guard]` `src/__tests__/vocabulary.test.ts`. Three rules, each carrying **the files it
      governs**, because the same word is right on one surface and wrong on the next: "conversation"
      is legitimate in Conversation_Mode's own control and wrong on the sessions surface, where the
      thing listed is a stored Session
    - Fixed: project → workspace (`panel-state.ts`, `RulesEditor.tsx`), conversation → session
      (`SessionsView.tsx`), plugin → extension (six strings in `Extensions.tsx`, two in `Trust.tsx`,
      the `CommandCategory` member and its emitter in `plugins.ts`)
    - Wire names are deliberately out of scope — `lib/plugins.ts`, `getProjectRules`,
      `data-zoc-plugin`, and the `aliases: ["plugins", …]` a search box reads. Renaming them is a
      large diff that changes nothing on screen, and an alias is discovery: someone who types the
      word we stopped using should still find the surface
    - The guard justified itself on its first run, naming a violation in `Trust.tsx` written minutes
      earlier ("…tasks, and plugins may do in this workspace"). Mutation-checked three ways, one per
      rule, each failing with exactly its own offender at the line the editor shows
    - Its extractor reads copy, not code: quoted strings minus module paths and class lists, plus JSX
      prose only where the tag-stripped residue carries no `=`, `{`, `}` or `;`. A seam test proves
      `getProjectRules(sessionId)` is ignored while the sentence beside it is caught
    - _Requirements: UR6.9_

## Phase 9 — Provenance ledger (UR7) · W3

- [x] 9. Answer "which Run wrote this line, with which model"
  - [x] 9.1 Extend `ApplyReceipt` (`features/chat/review/apply-receipt.ts`) with `runId`,
        `modelId`, Conversation_Mode, a prompt hash and a timestamp. It records applied files
        and a checkpoint id today and carries none of these (fact 14)
    - `applyReceiptOf(plan, result, record)` folds the ledger record into the receipt so the card
      renders one object instead of joining two on screen. A receipt with no record is still legal:
      an apply Rust could not record must not blank the card it already earned
    - _Requirements: UR7.1_
  - [x] 9.2 `[Rust]` Persist an append-only ledger per workspace under `.zoc/`
    - `[Guard]` A record written, the app restarted, the record still answering. A ledger
      held in renderer memory proves nothing
    - `apps/desktop/src/provenance.rs`: one JSON object per line under
      `<workspace>/.zoc/provenance.jsonl` (`LEDGER_RELATIVE_PATH`). Append-only in the strong
      sense — no code path in the module rewrites or truncates the file, so a doctored history is
      not a state it can produce
    - `append_survives_reload_and_query_marks_external_edits_superseded` is the restart: it writes,
      drops everything, loads from the bytes on disk and asks again
    - _Requirements: UR7.2, UR7.3_
  - [x] 9.3 Join the ledger to `CheckpointStore` by checkpoint id, so provenance and rollback
        describe one event rather than two overlapping accounts.
        `crates/hotpath/src/checkpoint.rs` already records each touched path's pre-apply bytes
        and mode
    - The record is written _after_ `checkpoints.capture` in `runtime_bridge.rs`, and that ordering
      is the design: a rollback restores every file byte-for-byte and deliberately leaves the record
      standing. The ledger says what a Run did, not what survived
    - `the_four_file_actions_round_trip_through_apply_and_rollback` now states that instead of
      asserting the tree is identical: it removes `LEDGER_RELATIVE_PATH` from both snapshots,
      compares the rest, then asserts the record is still loadable and now reads `superseded`. The
      old form failed the moment UR7 started writing at the apply boundary
    - _Requirements: UR7.4_
  - [x] 9.4 Query by path and line range; answer with Run, model, time, and a link to that
        Run's transcript
    - The command, its capability entry and `provenanceQuery` all shipped with no caller outside a
      bridge test: the ledger was queryable and unaskable. The caller is an editor action —
      `zoc.provenance-for-selection`, context menu "Zoc: Which Run wrote this?" — over the current
      selection, because the question outlives the transcript that answered it once
    - `features/editor/provenance-lens.ts` holds the answer, kept out of `MonacoView` so it can be
      asserted without Monaco. The newest record wins the title and the earlier ones are counted
      rather than dropped: the ledger is append-only, so an earlier Run over the same lines is
      history, not noise. The transcript locator is carried in the answer's text — a Run id alone
      names the transcript without being a way back to it
    - `provenanceQuery` now throws instead of degrading to `[]`. "No Run wrote this line" and "the
      ledger could not be read" are different facts, and a provenance surface that renders the
      second as the first is worse than no surface at all
    - `[Guard]` `features/editor/__tests__/provenance-lens.test.ts` (the wording, the range sent
      low-to-high because a selection dragged upwards is inverted, the two failure modes kept
      apart), one case beside the fake Monaco in `inline-completions-monaco.test.tsx` (the action
      exists and sends a workspace-relative path, which is the pair of facts that were missing),
      and the rejection case in `provenance-offline-bridge.test.ts`. Seven mutations, each killed
    - `workspaceRelative` moved into `lib/paths.ts` next to `isWithin`: Rust's `safe_relative`
      refuses an absolute path and the store holds nothing else. `Breadcrumbs.tsx` was already
      doing it by hand and now shares the helper
    - _Requirements: UR7.5_
  - [x] 9.5 Export a report over a path or the workspace
    - `provenance_export` writes `<workspace>/.zoc/provenance-report-<timestamp>.md` and returns the
      path with a record count. A file write, not a share: the surface reports where it landed
    - Both scopes have a control on the receipt card — one path, and the whole workspace
    - _Requirements: UR7.6_
  - [x] 9.6 Offer — do not impose — a commit trailer attributing agent-authored commits
    - `provenance_commit_trailer` returns the `Zoc-Run: <runId>` line as a value. "Do not impose" is
      structural rather than a promise: nothing in the module runs git, so there is no code path
      that could write a commit even if a caller asked. `trailer_is_offered_as_a_value_and_not_written`
      is the guard
    - _Requirements: UR7.7_
  - [x] 9.7 `[Security-relevant]` `[Guard]` Assert no provenance record leaves the machine.
        This is the requirement that makes the feature trustworthy rather than telemetry
    - Two processes, because there are two ways out. `features/chat/__tests__/provenance-egress.test.tsx`
      drives every control on the block with `fetch` stubbed to _resolve_ (a refusing stub cannot
      tell "nothing was sent" from "sent and swallowed"), asserts no request and no telemetry event,
      and asserts every anchor on the card is a `zoc://` locator
    - The same file proves the upload channel refuses a record through a cast — `trackEvent` is
      typed against `TelemetryEvents`, so the type system is not the backstop a JS caller meets;
      `isTelemetrySafePayload` is, whole record, by `prompt_hash`, by `files`, nested in an envelope
      and nested in an array
    - `provenance.rs`'s `the_ledger_module_cannot_send_anything` covers the fourth way — Rust
      reaching the network directly, where no renderer test can see it. Its needles are
      `concat!`-split so the scan does not match its own list, and it asserts two things it _should_
      find so a renamed file cannot make it vacuous
    - Six mutations, each killed by exactly its intended test: a `reqwest` call in the module, the
      safety check deleted from `trackEvent`, its recursion removed, a POST added to the export
      handler, the transcript link repointed at an `https://` host, and `file_is_superseded` forced
      to `false`
    - _Requirements: UR7.8_
  - [x] 9.8 When a path was edited outside the app, report the record as superseded rather
        than keep claiming the agent wrote those lines
    - `superseded` is recomputed on every query by comparing the recorded `post_digest` to the bytes
      on disk (`file_is_superseded`), never stored. A stored flag would need a watcher and would be
      wrong the moment one was missed
    - _Requirements: UR7.9_

## Phase 10 — Enforced offline mode (UR8) · W3

- [x] 10. Make "local-first" checkable
  - [x] 10.1 `[Rust]` `[Security-relevant]` One gate — `apps/desktop/src/net_guard.rs` — that
        every outbound client passes through, refusing non-loopback destinations while offline
        mode is on
    - A check at each call site is rejected: the next call site added will not have it, and
      the failure mode is silent egress from a product whose selling point is that it does not
      do that
    - Known egress today: huggingface.co (`model_catalog.rs:35,40`), cloud provider adapters,
      MCP servers, the Tauri updater, provider-native web search (fact 15)
    - `NetGuard::from_process()` is built once in `lib.rs` and managed, so every holder shares one
      decision; `check_url` is the whole of it. Call sites: `model_catalog.rs` (catalog and
      download), `updater.rs` (both the manifest and the payload URL), `runtime_bridge.rs`. The
      renderer never decides — it asks through `offline_status` / `network_check`
    - `sidecar.rs` exports `ZOC_OFFLINE` into the spawned runtime's environment rather than trusting
      it to ask back. A sidecar that starts before Desktop_Core answers, or one whose bridge call
      fails, is then still offline: enforcement crosses the process boundary as data, not as a call
    - _Requirements: UR8.1, UR8.2_
  - [x] 10.2 Filter network-shaped tools out of the Run's registry at build time.
        `tools/registry.ts` already builds per mode, so per-policy is the same seam. A tool
        that exists and refuses burns a model step and confuses the transcript
    - Done in `composition.ts`, one level above the registry: MCP discovery is skipped entirely
      (`{ servers: [], tools: [] }`) and `mcpTools: []` is passed in, so the descriptors are never
      built rather than built and filtered. The routing chain is narrowed to local providers and a
      cloud model request is refused with `ErrorCode.OFFLINE` before admission
    - `gate.ts`'s `authorizeProviderExecutedTool` still refuses web search while offline. That is not
      a redundancy: provider-executed tools are declared to the provider, not built here, so
      omission is not available for them and a refusal is the only lever
    - _Requirements: UR8.3_
  - [x] 10.3 Expose the effective allow-list in the UI, so the claim is inspectable
    - `features/settings/sections/Privacy.tsx` renders `allow_list` and `blocked_categories` from
      `offline_status` — the resolved policy, not the stored setting, which is the difference that
      matters when `ZOC_OFFLINE` is what turned it on
    - _Requirements: UR8.4_
  - [x] 10.4 `[Guard]` **The test is the deliverable.** An integration test drives catalog,
        provider adapters, MCP, updater and web search and asserts refusal on each. Without
        it this feature is a checkbox, and a documented guarantee that is not enforced is
        worse than none — it converts a limitation into a broken promise
    - Five surfaces across two processes, so the deliverable is three files:
      `model_catalog.rs`'s `mod offline` (catalog + download), `updater.rs`'s tests (manifest +
      payload), and `apps/agent-runtime/src/http/__tests__/offline-gate.integration.test.ts`
      (provider adapters, MCP routes, provider-native web search)
    - Writing it found a real fail-open: `providerFetchThrough` consulted Desktop_Core and, when the
      bridge was unreachable, fell through to `fetch`. A gate that opens when the thing enforcing it
      cannot be asked is not a gate. It now honours `ZOC_OFFLINE` on that path, and
      `localhost.evil.example` is asserted **not** to read as loopback in the fallback
    - Each surface is also asserted to work with the gate off, in the same file. A test that only
      proves refusal cannot tell an enforced gate from a broken client
    - _Requirements: UR8.5_
  - [x] 10.5 Run the app with the host actually offline: no surface hangs, each states that
        it is offline within a bounded time
    - Done as a **timeout audit with one real black-hole measurement**, not by unplugging the
      host: every networked surface was traced to the deadline it actually applies, and the one
      surface that had none was fixed. `192.0.2.1` (TEST-NET-1, RFC 5737) drops SYNs on this
      host — verified, `curl --connect-timeout 1` returns at 1010ms with rc=28 — so it stands in
      for a black-holed network
    - The ledger: model-catalogue metadata 20s; catalogue downloads 20s **connect** with no
      whole-request deadline, deliberately, because one would abort a multi-GB download
      mid-stream; every TypeScript surface (provider adapters, MCP, web search) 10.5s measured,
      undici's default `connectTimeout` surfacing as `UND_ERR_CONNECT_TIMEOUT`; loopback health
      probes 3–5s inside a 120s readiness budget
    - The defect this found: **the updater had no timeout at all** — measured at 30.07s of hang
      against the black hole, and unbounded in principle, because `reqwest`'s default is none.
      `updater_check` now applies `METADATA_TIMEOUT` (20s) and a 20s `connect_timeout` through
      `configure_client`, which is the only bound that reaches `updater_install`'s download:
      plugin 2.10.1's `check()` writes `timeout: None` into the `Update` it returns, dropping
      the builder's deadline, while `configure_client` is cloned forward
    - Guards in `apps/desktop/src/updater.rs`: one behavioural, that a `connect_timeout`-bounded
      client gives up on the black hole (oracle is `is_timeout()` **and** an elapsed floor —
      either alone passes for a host that refuses instantly), and one structural, because
      `configure_client` takes the plugin's own `reqwest::ClientBuilder` (0.13, not re-exported,
      a different crate version from this crate's 0.12) so the wired closure is unreachable from
      a test and the behavioural one survives deleting both bounds
    - Confirmed in the packaged app on a first-run profile: the updater check **failed** rather
      than hanging, which is the whole requirement
    - _Requirements: UR8.6_
  - [x] 10.6 Toggling offline off restores normal behaviour without a restart
    - The policy is resolved per call rather than cached at startup, so `offline_set` returning the
      new status is the whole mechanism. The assertion is the integration test's "dispatches
      normally once offline mode is off, with no restart in between", in the same process as the
      refusal that preceded it
    - _Requirements: UR8.7_
  - [x] 10.7 Accept the setting from an environment variable, so the guarantee can be
        asserted against the packaged build and in CI
    - `ZOC_OFFLINE` (`net_guard::OFFLINE_ENV`), reported back as `enforced_by_env` so the UI can say
      the toggle is not the authority. The env wins over the stored setting in both processes, which
      is what lets CI assert the guarantee against a packaged build it cannot click
    - _Requirements: UR8.8_

## Phase 11 — Worktree isolation and routing (UR9, UR10) · W3

- [x] 11.1 `[Rust]` `git worktree add` per Run into `.zoc/worktrees/<runId>`; the Run's
      workspace root becomes that path
  - This needs no sidecar restart: the Gateway deliberately does not pin the workspace as an
    immutable `create_app(workspace_root=…)` override — `launch.py`'s own note records that
    pinning froze the root for the process's life
  - Four tiers, one run id. `worktree::create_with` adds the checkout on its own
    `zoc/run/<runId>` branch; `/workspace/isolate` binds it in `RunRoots`, so every later path
    the runtime sends resolves through `confine_for_run` against that tree; `RunManager.begin`
    asks for it; and the panel asks for the Run to be isolated in the first place with
    `isolation: true` on `POST /v1/runs`, from a menu setting rather than a header control
  - The binding is what makes this true rather than likely. The guards are
    `create_makes_a_worktree_on_its_own_branch`,
    `the_isolate_route_binds_the_run_so_its_writes_land_in_its_worktree`, and — at the other end of
    the chain — the panel's `asks for a worktree only after the menu setting is turned on`
  - _Requirements: UR9.1_
- [x] 11.2 `[Guard]` Two concurrent isolated Runs never write the same path in one checkout
  - `two_concurrent_isolated_runs_cannot_write_the_same_path` writes the same relative path from
    two bound Runs and reads two different files back, with the main checkout holding neither.
    `an_isolated_run_cannot_escape_its_worktree` is the other half: confinement is per Run, so a
    crafted path cannot reach the neighbouring tree, and a traversing run id is refused before
    git runs at all
  - _Requirements: UR9.2_
- [x] 11.3 Review each isolated Run's diff against the base before anything merges back;
      present conflicts rather than resolving them silently
  - `worktree_diff` stages first and diffs `--cached` against the base, so a file the Run
    _created_ is in the review rather than invisible. `WorktreeReview` splits that one diff per
    file (`worktree-diff.ts`) and reuses the transcript's own hunk parser for the tinted lines
  - A conflict is reported, never resolved: `merge_with` runs `git merge --no-commit --no-ff`
    and aborts before answering, and the card names the paths and does **not** call `onResolved`
    — dismissing it would hide the only surface those paths appear on. `staged` is likewise not
    committed; the message stays the user's to write
  - Two defects found on the way and fixed at the root: the shared diff parser dropped any line
    beginning `---`, so a _removed_ markdown rule rendered as nothing while still being counted;
    and `worktreeDiff` swallowed a failed read into `""`, which the review would have shown as
    "no changes" above a Merge back control
  - _Requirements: UR9.3, UR9.7_
- [x] 11.4 Remove the worktree on abandon, leaving the main checkout untouched
  - `remove_takes_the_worktree_and_branch_and_is_idempotent`, and on the panel side the Abandon
    control calls `worktree_remove` and never `worktree_merge` — asserted, because a merge on the
    way out is exactly the thing abandoning is supposed to rule out. A failed read does not
    strand the worktree either: the card keeps offering all three answers
  - _Requirements: UR9.4_
- [x] 11.5 Respect the existing slot admission (`agent-runtime/src/http/admission.ts`)
      rather than adding a second concurrency limit
  - A position, not a mechanism: isolation happens in `RunManager.begin`, after `SlotManager`
    granted the Slot and before the stream opens. The assertion —
    `isolates only the Runs that hold a Slot, and the queued one when it is promoted` — pins it at
    capacity 1: the queued Run has no checkout until it is promoted, so the number of worktrees
    being written at once is the Slot budget and nothing else
  - _Requirements: UR9.5_
- [x] 11.6 Degrade to single-checkout behaviour in a non-repo workspace, and say why
  - `isolated: false` with a `reason` is a **success** at every tier:
    `a_non_repository_degrades_to_the_single_checkout_and_says_so`,
    `a_missing_git_degrades_and_names_git`, and `a_degraded_isolation_is_never_bound` — an
    unbound Run resolves against the shared checkout rather than a path that does not exist
  - The Run still runs. `run-driver.ts` writes `isolation_unavailable` into the stream and
    starts it anyway, because refusing the turn would turn a degraded worktree into a dead one
  - _Requirements: UR9.6_

- [x] 11.7 `[Rust]` Turn the llama.cpp supervisor into a pool: dynamic ports replacing
      `llama_server.rs:40`'s `const PORT: u16 = 8080`, one supervisor per resident model,
      the existing four-state machine per entry rather than one global
  - `LlamaPool` holds one `Arc<LlamaServerSupervisor>` per resident model and `entries.last()`
    is the primary, so `llamacpp_status` still answers about the model the user just asked
    for. The four-state machine moved _into_ the entry untouched — `generation` and
    `load_lock` are per entry now, which is what lets two models start at once
  - Ports come from `plan_port(requested, taken)`: absent or `0` → bind `127.0.0.1:0` and read
    the port back, a free pin is honoured, and a pin a resident model already holds is
    reassigned and names the holder. That last case is why Settings → Models can keep seeding
    8080 unchanged. `prop_resident_models_never_share_a_port` and
    `a_load_evicts_the_other_models_by_default` are the pair that pin it;
    `prop_one_live_process` kept its name but says explicitly it is per supervisor now
  - UR10.6 is the _absence_ of a change: `keep_resident` is unset on every current caller, so
    one model still evicts the others and the single-model path is byte-identical
  - The port had a second reader nobody would have found from the Rust side. The runtime
    resolves a local model against a constant, and the editor routes are `z.strictObject`s
    with no `baseUrl` field by design — so ghost-text and Cmd-K would have been pinned to
    8080 for good the moment a catalogue download (which writes no `port`) got a dynamic one.
    Desktop_Core now passes `ZOC_STUDIO_LLAMACPP_STATE_PATH` to the sidecar and
    `residentLocalBaseUrl()` reads the published endpoint per call; 7 tests, three of them
    driving the real transport and asserting the recorded URL
  - Two renderer paths derived an endpoint instead of reading one, both reachable in the
    window between "the gate saw a ready model" and "the request is built":
    `setSelectedModel` carried the outgoing model's port into the incoming model's `starting`
    status, and `resolveRunModelContext` fabricated `http://{record.host}:{record.port}`.
    Both are gone, guarded by `llamacpp-endpoint-freshness.test.ts` — whose third test swaps
    the model inside the awaited telemetry call, which is where that window actually is
  - **Found, not guarded.** The load path's lock ordering (`admission` before `pool.admit`,
    because `evict_others` replaces `entries` with the kept partition and a keeper that
    joined outside the lock can be evicted between its `admit` and its own eviction) has no
    automated test: the crate has no `tauri::test` harness, and a replica of `llamacpp_load`
    would assert about the replica. It carries a `debug_assert!` in `evict_others` instead
  - **Found, not fixed.** Removing the _selected_ model in Settings → Models clears the
    selection without unloading, so its server stays resident (pre-existing, more visible
    now). `LOCAL_PROVIDER_CEILING = 1` in the runtime only bites under `keep_resident: true`,
    which nothing passes yet. Per-model renderer status and a pool-wide status command are
    11.8's, with the bridge's `keepResident`
  - Green: `cargo test --workspace` **323** (desktop lib 272, 0 failed, 1 ignored), frontend
    **275 files / 1948 tests**, agent-runtime **46 / 626**; `pnpm typecheck` clean, `pnpm lint`
    0 errors and the same 13 warnings, `cargo fmt --check` clean on both touched files,
    clippy unchanged at 6 pre-existing warnings
  - _Requirements: UR10.1_
- [x] 11.8 Map task class → model by policy, covering summarisation, commit messages and the
      main reasoning loop; show per task which model ran it and how long it took
  - One policy, `providers/task-routing.ts`, three classes. `reasoning` returns the Session's
    selection unchanged — it reads as a no-op today and is the single line 11.9 has to reach.
    The two auxiliary classes substitute only under three conditions at once: the **same
    provider**, a strictly cheaper output price, and a context window no smaller than the
    selection's. That first condition is the load-bearing one — routing must never widen the
    set of hosts a Session talks to, or a fold would turn an offline-legal Run into an egress.
    `task-routing.property.test.ts` states it as monotonic egress rather than as three
    separate rules, because the three are only interesting together
  - The auxiliary path is one provider call with no tools and no stream:
    `agent/aux-generate.ts`, driving summarisation from the Run and commit messages from
    `http/commit-message-routes.ts` (`POST /v1/commit-message`). The renderer's
    `lib/commit-message-client.ts` assembles the staged diff per path — `git_diff` is
    per-file, so the whole diff is a concatenation with a header per path, and the cap emits
    `[diff truncated: N more file(s) omitted]` into the prompt: a message describing half a
    commit is worse than one that says it only saw half
  - **R34.1's automatic fold was dead and this is what found it.** `compactIfNeeded`, the
    threshold, the writer and the pin the next Run reads all existed; the one missing piece
    was `RunContext.compaction`, which composition never supplied, so a Session grew until the
    provider refused it. The key is the routed generator now, which is also how the fold ends
    up on the cheapest model on the same provider without the caller choosing it
  - UR10.3 is three surfaces and one rule — an unmeasurable figure produces **no cell**, not a
    zero (R13.10's rule, generalised). The usage line's `duration` needed no wire field: the
    message metadata already carries `startedAt`/`finishedAt` and `finishedAt` is written on
    `finish`, so a settled Run has a wall time, a streaming one has none, and a clock that ran
    backwards or will not parse is refused rather than reported as a negative. CompactionRow
    reads `model · duration`, and shows the model alone rather than a bare duration, because a
    duration with no model misattributes the fold. The commit panel names the model that wrote
    the message. `CompactionPart.model`/`durationMs` are the only wire additions, both
    optional in both languages, so a record written before them omits the line
  - The guard trap worth keeping: `vi.clearAllMocks()` clears calls but **not** the
    implementations `mockResolvedValue` installed, so the truncation and empty-diff fixtures
    leaked forward and nine of thirteen tests asserted the wrong failure. Per-test fixtures
    are re-armed in `beforeEach`; the six mutations each killed exactly their own guard
  - **Found, not fixed.** `agent/editor-generate.ts` still resolves without `providerFetch`,
    so ghost-text and Cmd-K bypass the net guard (pre-existing UR8.7 hole, unchanged by this
    work). The policy's local multi-model branch is unreachable until 11.9's pins and 11.10's
    residency give it a second resident model to choose between
  - Green: `cargo test --workspace` **323** (0 failed, 1 ignored), frontend **276 files / 1969
    tests**, agent-runtime **49 / 652**; `pnpm typecheck` clean, `pnpm lint` 0 errors and the
    same 13 warnings, traceability clean at 290 files
  - _Requirements: UR10.2, UR10.3_
- [x] 11.9 Let the user pin a model and override the policy for a Session. An automatic
      choice the user cannot correct is worse than no automation
  - One policy still, corrected in one place. The pin travels as `pins.summarisation` on
    `POST /v1/runs` and as `pin` on `POST /v1/commit-message`, and both routes only **carry**
    it — whether honouring it would widen egress stays `routeTask`'s decision, because a route
    that resolved a pin itself would be a second, unaudited caller of that policy. Both bodies
    are `z.strictObject`, so the nested pin is strict too
  - **There is no `reasoning` member, deliberately.** `modelRef` already _is_ the reasoning
    choice, so a `pins.reasoning` could only agree with it or contradict it; the schema has no
    field for it and closed means 422. Accepting and ignoring one would silently drop the
    correction the user just made
  - The pin lives in `useApp` (`modelPins`, `setModelPin`, `localStorage` under
    `zoc-studio.model-pins.v1`), not in panel state and not in a new module: it has two readers
    — `ChatPanelHost` in React and `lib/commit-message-client.ts` from a button handler — and a
    per-window `useState` would give Source_Control and the menu different answers for one
    Session. `activeSessionModelPin()` is the one crossing point, so the renderer's `llamacpp`
    becomes the runtime's `local-llamacpp` once. An untranslated pin is not a fallback to the
    policy: the runtime cannot resolve it, so the auxiliary call fails outright with no surface
    to report on
  - A radio submenu over a boolean "use my model for background tasks": UR10.4 says pin _a
    model_, and a boolean would make the wire pin always echo the selection — exactly what
    11.8's own guard calls wrong. `pinnableModels` decides the rows and has two filters, each
    removing a choice the runtime would refuse rather than honour: a keyless cloud model (the
    same gate submission uses), and any cloud model while the selection is local (`routeTask`
    refuses a pin that widens egress). The other direction is offered on purpose — pinning a
    local model while chatting to a cloud one _narrows_ egress. The radio value is matched
    against the offered rows rather than parsed, so a stale or unknown value degrades to
    Automatic instead of naming half a model
  - Automatic sends nothing at all, at three layers: the store deletes the entry rather than
    recording a `null`, the panel omits `pins`, and the client omits `pin`. A pin filled in
    from the selection reads to `routeTask` as a correction and stops it looking for the
    cheaper model UR10.2 exists to find
  - **Found and deleted:** Settings → Models' "Defaults per task" card. It persisted
    `zoc-studio.task-defaults.v1` that **nothing read**, under five invented task keys
    (`chat`/`edit`/`review`/`test`/`explain`) that are not the runtime's three classes, under a
    header promising "the agent honours these unless overridden in a session" — the claim 11.9
    actually implements. No test asserted it, so deletion was the smaller diff; `loadTaskDefaults`
    and `saveTaskDefaults` went with it
  - Eleven mutations, each killing exactly its own guard: strict `taskPinsSchema` ⇄ the
    reasoning-pin 422; the route's `pins` field and the commit-message handler's spread ⇄ the
    two carries-the-pin tests; an always-sent pin ⇄ the omission tests; optional `provider` ⇄
    the half-reference 422; the panel's dispatch spread and the transport's `wireProviderId` ⇄
    the end-to-end and local-translation tests; each `pinnableModels` filter ⇄ its own row
    test; the viewer gate ⇄ R1.4; and in the store, the empty-id refusal, the delete-on-null and
    the `persistModelPins` call ⇄ their three tests
  - The guard trap worth keeping: this Vitest environment's `localStorage` is a bare object
    with **no** `Storage` methods — not `clear`, not `removeItem`, not even `setItem` — and
    `persistModelPins` catches, so a test that set a pin and read the key back would assert
    `null` whether persistence worked or not. The storage half installs a two-method `Storage`
    stub and asserts what was written to it
  - Green: `cargo test --workspace` **323** (0 failed, 1 ignored), frontend **278 files / 1985
    tests**, agent-runtime **49 / 657**; `pnpm typecheck` clean, `pnpm lint` 0 errors and the
    same 13 warnings, traceability clean at 291 files. `pytest` has three pre-existing gateway
    failures on untouched files (error-code copy, event twins, the generator's missing trailing
    newline in `shared-types/typescript/src/index.ts`)
  - _Requirements: UR10.4_
- [x] 11.10 `[Guard]` Refuse a residency that will not fit, naming the model that would have
      to be evicted; keep single-model as the default
  - The refusal is `plan_residency` in `apps/desktop/src/hardware_fit.rs`, and it does no
    arithmetic of its own: the residency question **is** `classify_fit`'s question asked about
    the sum of the weights, so the 1.25 overhead, the VRAM-vs-RAM rule and the
    "could-not-be-detected → tight" verdict are inherited rather than re-derived. That reuse is
    also what makes the refusal _checkable_ — the eviction list stops at the first prefix
    `classify_fit` no longer calls `Exceeds`, so "unload these and it fits" is that function's
    answer, not a second guess that can drift from it
  - Oldest resident first, because `LlamaPool` holds entries in load order and the model the
    user reached for longest ago is the one they will miss least. The names go in the message,
    not just in the returned list: a refusal the user cannot act on is a failed load with extra
    steps, which is what UR10.5's "SHALL name" is guarding against
  - **A model too large even alone names nothing.** `evict` comes back empty and the reason says
    unloading would not free enough. Listing every resident model under an instruction that
    would not help costs the user a model and still fails; the picker's own
    `local_model_hardware_fit` warning is the right place for "this model is too big for this
    machine", and inventing a second one here would duplicate it
  - UR10.6 is enforced as a boundary rather than left implicit: with nothing else resident
    `plan_residency` admits **unconditionally**, so the single-model load cannot acquire a new
    way to fail — and the refusal only exists on the `keep_resident: true` branch, which no
    caller passes yet. The default branch is unchanged; `a_load_evicts_the_other_models_by_default`
    still pins it
  - `LlamaPool::resident_footprints` supplies the numbers, mirroring `taken_ports`: paths copied
    out under the `entries` lock, `stat` done outside it (a syscall on the load path), the model
    being loaded excluded from its own residency, and an unmeasurable file counted as **zero**
    rather than as a reason to refuse — another model's path moving is not a refusal this user
    can act on
  - A refusal `unload`s the refused entry before reporting. Every other `fail_load` leaves its
    entry as the pool's primary in `Error`, which is harmless when it _is_ the only model — but
    here two others are serving, and `fail_load` rewrites the runtime-state file from
    `pool.snapshot()`, so leaving the refused entry primary would tell the sidecar and the
    Agent_Runtime the local server is broken while it answers requests
  - ponytail: every resident model is charged against the incoming load's memory target, so a
    CPU-only resident is counted against VRAM when the new load offloads. Upgrade path named in
    the doc comment — record each entry's `n_gpu_layers` and sum the two budgets separately
  - Eight mutations, each killing exactly its own guard: the empty-pool early return ⇄
    `the_single_model_load_is_never_refused` (UR10.6); an unconditional admit ⇄ all four refusal
    tests _and_ the property; newest-first iteration ⇄ the oldest-first test and the property's
    prefix assertion; never stopping early ⇄ the single-evictee test; the unnamed reason ⇄ both
    naming assertions; the missing `evict.clear()` ⇄ the names-nothing test; and in
    `resident_footprints`, ignoring `metadata.len()` and dropping the self-exclusion filter ⇄
    its two assertions
  - **Found, not guarded.** The `keep_resident` branch itself is still untestable — the crate has
    no `tauri::test` harness, so `llamacpp_load` has no test at all (11.7 recorded the same gap
    for its lock ordering). Both halves either side of the branch are guarded pure functions;
    what no test can see is the four lines that join them
  - Green: `cargo test --workspace` **332** (0 failed, 1 ignored), frontend **278 files / 1985
    tests**, agent-runtime **49 / 657**; `cargo fmt --all --check` clean, `clippy` unchanged at
    the same pre-existing warnings, traceability clean at 291 files, lint-suppression policy
    clean. `pytest`'s three pre-existing gateway failures are unchanged
  - _Requirements: UR10.5, UR10.6_

## Phase 12 — Release gate (UR11) · this week

- [x] 12.1 Run the full gate and compare **totals**, not colour: `pnpm check`, `pnpm test`,
      `pytest scripts/tests`, `cargo test --workspace`. `clippy`/`fmt` are red on untouched
      files before this work (A8)
  - Green: `pnpm check` through all seven stages (0 errors, the same 13 pre-existing warnings);
    frontend **256 files / 1787 tests**; agent-runtime **45 / 588**; `pytest scripts/tests` all
    passing; `cargo test --workspace` **269**
  - One flake observed and not chased: `features/editor/__tests__/inline-completions-monaco.test.tsx`
    failed once in a full run and passed alone, in pairs, and in three subsequent full runs. It is
    mock-heavy Monaco and untouched by this work; recorded so the next person sees it is known
  - _Requirements: UR11.1_
- [x] 12.2 Launch the packaged build on a machine with no prior installation and complete
      first run to a usable state
  - Scope, stated rather than glossed: this machine carries the dev tree, so "no prior
    installation" is an **isolated profile** — `HOME` and all four `XDG_*` dirs pointed at an
    empty directory, `env -i`, `PATH=/usr/bin:/bin`, cwd outside the repo, launched from the
    `.deb` payload rather than from `target/`. What that cannot cover is a machine missing a
    system library the `.deb` declares; the dependency list is Tauri's, unchanged
  - It rendered: `cache/mesa_shader_cache/` filled and `data/ai.zoc.studio/` was created, so the
    webview came up on the GPU rather than the process merely staying alive
  - **This found a real first-run defect, and it was fixed.** The packaged app could not start
    its agent runtime at all on a profile with no workspace: seven `exit_code=1` crash reports in
    32s, and the Chat_Surface reading `crashed` before the user had chosen anything. Cause was a
    disagreement between two correct halves — `readEnv` in `main.ts` refuses to start without
    `ZOC_STUDIO_WORKSPACE` rather than resolving paths against whatever directory it was spawned
    from, while `supervise_runtime` spawned it immediately at boot and passed an empty string
  - Fixed on the Rust side, twice over, because the refusal in `main.ts` is worth keeping:
    `supervise_runtime` now defers the spawn while no workspace is set and waits on the restart
    notification, and `set_workspace_root`/`desktop_config_set` restart **both** supervisors on
    the onboarding first selection through one shared helper. Only the Python sidecar was
    restarted before, so even after the user picked a folder the runtime was left to discover it
    through its own crash-backoff loop — up to `MAX_BACKOFF`, 30s of no agent
  - Verified in the package after the fix: one `agent runtime start deferred` line, **zero** crash
    reports, `crashes/` never created. With a workspace configured the same binary announced
    `ZOC_RUNTIME_PORT=33005`, answered `/health` with `{"status":"ok","service":"agent-runtime"}`,
    and refused unauthenticated `/v1/runs` with `401 unauthorized` — as did the bridge on its own
    port, so the loopback surfaces are guarded in the shipped build and not just in tests
  - Guards: `the_first_selection_restarts_both_supervisors` and
    `a_workspace_switch_restarts_neither_supervisor` in `workspace.rs` (the second is what stops
    the first being satisfied by restarting unconditionally, which would kill the live rebind),
    `a_selection_that_lands_before_the_wait_still_wakes_the_supervisor` for the `notify_one`
    permit the deferral depends on, and one structural test that the workspace check precedes the
    spawn — the loop needs a real `AppHandle` with a configured sidecar, so nothing can drive it.
    All four mutation-checked: dropping `runtime.restart()`, restarting on every switch,
    inverting the deferral condition, and `notify_one` → `notify_waiters` each fail exactly one
  - _Requirements: UR11.2_
- [x] 12.3 Verify every bundled MCP server starts **in the packaged binary**, not in a source
      checkout. This is `../tasks.md` 12.4's manual per-OS pass, made specific
  - All three — `docs`, `git_history`, `web_search` — started from the installed `.deb` binary
    under `env -i` with cwd outside the repo, exiting 0 in 330–346ms each with stdin at EOF,
    which is what a healthy stdio MCP server does when its transport closes
  - `--help` is **not** an acceptable check here and was not used: it returns before the dynamic
    import, so it passes on a bundle whose `mcp_servers` package was silently collected as
    nothing — the exact failure this repo has already had once
  - Negative control, so the flag is proven honoured rather than ignored:
    `--mcp-server definitely_not_a_server` exits 2 with "unknown bundled MCP server"
  - Also observed incidentally in the running package: launching the app spawned all three as
    child processes, so the wiring works and not merely the entry point
  - _Requirements: UR11.3_
- [x] 12.4 Verify the engine starts with no manual llama.cpp setup — `../tasks.md` 10.4
  - The bundled `llama-server` from the `.deb` payload loaded a 1.1GB Q4_K_M GGUF under `env -i`
    with `PATH=/usr/bin:/bin` and nothing llama.cpp-shaped installed on the host, reported
    `{"status":"ok"}`, and `/props` echoed back the model path and `n_ctx` it was given. The app
    resolves the same file: `resolve_server_binary_in` prefers the `externalBin` beside the
    executable, which in the package is `/usr/bin/llama-server`
  - **This found a packaging defect in the portable tarball.** `scripts/release.sh` assembled it
    from three hand-copied binary blocks with a comment claiming "all three externalBin entries",
    but `tauri.conf.json` lists four — so the `.tar.gz` shipped an app with no engine while the
    `.deb`/`.rpm`, which Tauri builds from that same list, were fine. Fixed at the registry: the
    step now reads `bundle.externalBin` from `tauri.conf.json` and fails loudly on a binary it
    cannot find, so a fifth entry cannot silently miss the tarball
  - Verified in the rebuilt artifact: `bin/` carries `zoc-studio` plus all four of `llama-server`,
    `zoc-studio-agent`, `zoc-studio-agent-runtime`, `zoc-studio-hotpath`
  - _Requirements: UR11.4_
- [x] 12.5 End-to-end: download a model, load it, prompt it, and read an answer that renders
      with UR1's typography — `../tasks.md` 8.4
  - Download → load → prompt → answer, all through packaged binaries: a 1.1GB Q4_K_M GGUF pulled
    from the Hub, served by the bundled engine, and driven by the packaged
    `zoc-studio-agent-runtime` with `local-llamacpp` resolving its port from the published
    `llamacpp-runtime.json` — the UR10.1 path, not the 8080 default
  - The Run completed through the real event stream: `start` → `run-lifecycle running` →
    `text-start` → 23 `text-delta`s → `text-end` → usage → `finish` → `run-lifecycle completed`,
    3.75s at 35.6 tok/s, assembling into a coherent English sentence
  - What was **not** observed: the answer rendering in the transcript. It was read off the SSE
    stream, not off a screen, so the typography clause rests on the renderer suite and
    `brand-literals.test.ts` rather than on a human looking at pixels. That is the one part of
    this box a checkout cannot close
  - _Requirements: UR11.5_
- [x] 12.6 Confirm no W2 or W3 surface ships in a partial state (A10)
  - The audit read every W2 (UR13, UR3–UR6) and W3 (UR7–UR10) surface against A10's actual
    test — **absent is permitted, partial-and-visible is not** — and found one violation, in
    the one place a partial surface cannot be seen: an unenforced guarantee rather than a
    half-drawn control
  - **UR8's editor hole, now fixed.** 11.8 recorded it as "Found, not fixed" and misfiled the
    clause (it cites UR8.7, restore-without-restart; the breach is UR8.1, and UR8.5 is what
    makes it a requirement failure rather than a bug). `agent/editor-generate.ts` was the only
    one of four `resolveModel` call sites that did not take `providerFetchThrough`, so with
    offline mode on a Run against a cloud model was refused while ghost text and ⌘K on the
    **same** model were not. Autocomplete is the highest-frequency provider call in the app,
    which made this both the widest hole and the quietest: both editor routes fail quiet by
    contract, so from the surface a refusal and a leak are the same picture
  - Fixed at the root in two lines — `EditorGeneratorDeps.fetch`, spread into `resolveModel`
    exactly as `aux-generate.ts` does it, and the `fetch: providerFetch` that `composition.ts`
    now hands `createEditorGenerator`. Not in the route: the route would have to decide which of
    its two bodies name a cloud model, and that is `resolveModel`'s question already
  - `fetch` stays **optional** in the type on purpose. Requiring it would edit eight tests that
    inject `streamImpl` and have no transport to hand it, and would diverge from the auxiliary
    generator for no gain. The cost is that the omission compiles, so the wiring is guarded
    behaviourally instead — which is the third test
  - `[Guard]` `offline-gate.integration.test.ts` gains "surface 4: the editor's completions and
    ⌘K", 13 tests → 16. The generator refuses a cloud completion **and the gate was asked about
    `https://api.openai.com/`**; the same request dispatches exactly once with offline mode off,
    so UR8.7 is covered for this surface too; and the refusal survives the route table
    `composition.ts` builds, driven over real HTTP against `POST /v1/completions`
  - The oracle trap worth keeping: `rejects.toThrow()` is the wrong assertion here. `streamText`
    reports a transport error through `onError` and then ends `textStream`, so the generator
    resolves to an **empty stream** — which is also exactly what an unconfigured editor produces.
    A test asserting only "no tokens" passes whether the request was refused or merely empty. The
    oracle is the empty stream _plus_ `dispatched === 0` _plus_ the one gate question naming the
    host
  - Two mutations, each killing its own layer: dropping the `fetch` spread in
    `editor-generate.ts` failed all three tests, and their run times jumped to 1011/378/354 ms
    because the mutant reached `api.openai.com` for real — the hole demonstrated rather than
    argued. Dropping `fetch: providerFetch` in `composition.ts` failed **only** the HTTP test,
    which is the whole reason that test exists
  - **UR8.5 is now satisfied whole, and here is the ledger** — checked after the fix, because the
    clause names five surfaces and no single suite drives all five. `net_guard.rs`'s
    `BLOCKED_CATEGORIES` is the list, and each entry has both a guard call and a refusal test:
    model catalog → `model_catalog.rs`'s `require_network`, five tests including
    `hub_metadata_is_refused_before_a_socket_is_opened` and the loopback-mirror exemption; updater
    → `updater.rs`'s `guarded_request`, with `offline_refusal_happens_before_the_updater_request_is_created`
    and its UR8.7 twin; cloud providers, MCP and web search → this file's three 10.4 describes.
    The split is Rust for the two surfaces Desktop_Core owns the client for and TypeScript for the
    three the runtime owns — not a gap, but worth writing down, since reading either suite alone
    makes UR8.5 look half-covered
  - **All four `resolveModel` call sites now pass the guarded transport** — `aux-generate.ts` (as a
    dep), `editor-generate.ts` (this task), and both of `composition.ts`'s, the selection and the
    fallback chain. The only remaining bare `fetch(` in the runtime's non-test source is
    `keys.ts`'s vault POST, which is loopback to Desktop_Core and allowed by the gate regardless
  - **Clean sweeps, recorded so nobody re-audits them:** every persisted `localStorage` key has
    a reader (11.9 deleted the last orphan); every command the bridge names has a Rust
    registration; no settings-registry entry is unread, and `registry-has-readers.test.ts`
    already guards that class; provenance query, export and the commit trailer each have a UI
    caller; `WorktreeReview.tsx` and `provenance-lens.ts` are mounted rather than orphaned;
    first run's catalog download is a real `model_catalog` download
  - **`features/agent/` is dead, not partial.** 105 files under 67 top-level entries, all tracked
    and unmodified against HEAD, and **not one `import` from outside the tree** — every external
    mention of the path is a comment explaining what moved out of it. Nothing renders it and no
    bundle carries it, so A10 does not reach it and deleting it is not this task's diff. The
    memory that 26.1 removed the tree is wrong: HEAD still contains all 105 files
  - **The release document was the second finding.** `RELEASE_NOTES_v0.0.3.md` and `CHANGELOG.md`
    named two limitations that no longer exist — per-hunk apply (4.9 wired it: the selection
    travels with the decision and the runtime narrows the call) and "the model catalog is not in
    first run" (`CatalogDownload` is mounted in the wizard's model step) — plus a `cargo fmt` that
    is now clean and three stale test totals. The catalog bullet was **rewritten, not deleted**:
    the true limitation is that the _setting_ is off by default, which is a deliberate choice
    about reaching Hugging Face rather than a missing surface. Offline mode's fix is named there
    now as well, because a user who trusted that switch needs to know what it did not cover
  - Green: frontend **278 files / 1985 tests**, agent-runtime **49 / 660** (+3, this task's
    guard); `pnpm typecheck` clean, `pnpm lint` 0 errors and the same 13 warnings, traceability
    clean at 291 files, lint-suppression policy clean, `deps:policy` clean, `schema:check` up to
    date, Prettier clean on all five touched files. Rust and `pytest` are carried forward — no
    `apps/desktop/` or `scripts/` file is in this diff (`cargo test --workspace` **332**, 1
    ignored; `pytest`'s three pre-existing gateway failures)
  - _Requirements: UR11.6_
- [x] 12.7 Write release notes naming the UR2 defects fixed, because a user who saw the old
      behaviour needs to know it is gone
  - `RELEASE_NOTES_v0.0.3.md` and a `CHANGELOG.md` entry. Each defect is written as the symptom the
    user saw, then the producer that was actually wrong — the markdown block that Preflight removed,
    the diff producer with no caller, the approval that could not be answered, the completion call
    that never settled, the `--collect-submodules` import that collected nothing
  - A **Known limitations** section names what is not built rather than letting a user find it:
    per-hunk apply, the three panes the Assistant view hides, the catalog's absence from first run,
    one theme, and the red Rust lints
  - `VERSION` is **not** bumped: stamping a version is a release action, and `pnpm version:stamp`
    propagates it into six manifests. The notes are written for 0.0.3 and wait for that decision
  - _Requirements: UR11.7_

## Phase 13 — The Assistant surface (UR13) · DONE

The design canvas's band 02 (`ch-01`…`ch-03`), which is the surface a user launches into. No chat
logic changes here: `ChatPanelHost` is the seam 25.6 built for exactly this, and every input the
panel takes is one it already supplied. See designs §13 for the two CSS decisions worth knowing
before editing this — `display: contents`, and `m-auto` over `justify-center`.

- [x] 13.1 Make the Chat_Surface a main view at full window width
  - [x] 13.1.1 `MainView` gains `"chat"`; the store boots into it. A cold boot has no file to
        show — `openFiles` is empty until something opens one — so the editor's first frame is an
        empty tab strip
  - [x] 13.1.2 `features/chat/AssistantView.tsx`: the Session rail beside `ChatPanelHost`,
        unchanged and constrained to `--zoc-measure`
  - [x] 13.1.3 Reach it from the Activity bar (toggling back to the editor, like Settings) and
        from the Command_Palette as `workbench.view.assistant` / `mod+0`. Registered as a command
        rather than a bare keydown, so the palette lists it and `keybinding-overrides.ts` can
        rebind it — a shortcut printed in a tooltip that nothing implements is the lie this phase
        is otherwise about removing
  - [x] 13.1.4 `[Guard]` `Shell` drops the right panel while this view is up. Two `ChatPanel`s on
        one `sessionId` construct two transports whose `reconnectToStream` calls race one stream
  - _Requirements: UR13.1, UR13.6_
- [x] 13.2 One measure, both widths
  - [x] 13.2.1 `--zoc-measure: 768px` in `globals.css`, applied to the host's root so the header,
        the transcript, the dock and the composer inherit it rather than each restating it
  - [x] 13.2.2 `[Guard]` The class is asserted, not a computed width: `css: false` means jsdom
        holds no stylesheet and a `getComputedStyle` check would read `""` and pass for ever
  - _Requirements: UR13.2_
- [x] 13.3 The home surface (`ch-01`)
  - [x] 13.3.1 `greetingFor(now)` — a pure time band over an injected clock, so 11:59 and 12:00
        are both assertable without freezing time for the module. No name in the greeting: this
        product has no account to read one from
  - [x] 13.3.2 The subtitle names the model and what it means for the data. A local model stays
        on the machine; a cloud model names the provider the prompt goes to. The canvas's
        unconditional "nothing is sent anywhere" is refused (designs §0)
  - [x] 13.3.3 `--zoc-font-display` / `--zoc-text-display`, used on the greeting only. Not a
        colour token, so `tokens.ts`'s mirror is untouched — the mirror test excludes non-colours
        by shape
  - [x] 13.3.4 Openers become cards with a detail line; `Suggestion` gains `detail`
  - [x] 13.3.5 Centre the composer with the greeting, via one wrapper that is `display: contents`
        in the transcript case
  - [x] 13.3.6 The composer stops calling the first message a follow-up, derived from the census
        the context meter already reads
  - [x] `[Guard]` `features/chat/__tests__/chat-home.test.tsx` — six assertions: the hour bands
        including both boundaries, the greeting and workspace, local vs cloud phrasing, a detail
        line per opener, a placeholder that is not "follow-up", and the wrapper's two classes
  - [x] `[Guard]` `features/chat/__tests__/assistant-view.test.tsx` — one panel and one rail, the
        measure class, and no create control without a workspace root
  - _Requirements: UR13.3, UR13.4, UR13.5, UR13.6, UR13.7_
- [x] 13.4 Mutation-check all seven guards: shift the greeting boundary to `<= 12`; drop the
      detail line; make the placeholder unconditional; force the wrapper to `contents`; hide the
      rail; drop the measure class. Each failed exactly its own assertion; restored with `cp`
  - _Requirements: UR12.1, UR12.5_
- [x] 13.5 Fix the dead click the new default view exposed
  - `ActivityBar`'s "clicking the active entry collapses the side panel" branch fires before the
    view switch. From the Assistant — where the side panel is suppressed and `activity` is already
    `files` — pressing Explorer toggled something invisible and returned, leaving the user on the
    view they were trying to leave. Scoped to `mainView !== "chat"`, so the branch keeps its old
    behaviour in the editor and cannot swallow the click that leaves the Assistant
  - Found by driving the running app, not by a test: this is the class of defect that needs a
    screenshot and a click, because every unit involved behaved exactly as written
  - `[Guard]` `components/layout/__tests__/activity-bar-assistant.test.tsx` — four assertions: the
    boot view is pressed, a panel entry leaves for the editor with the panel open, the collapse
    branch still works once the editor is up, and the Assistant entry toggles both ways
  - _Requirements: UR13.1_

## Verification

```
pnpm check                                   # schema:check → lint → lint:suppressions
                                             # → traceability → typecheck → deps:policy
                                             # → cargo check --workspace
pnpm test                                    # frontend + agent-runtime
.venv/bin/python -m pytest scripts/tests/ -q # build + packaging
cargo test --workspace                       # Rust
pnpm ladle                                   # visual review of the story surfaces
```

Compare against the Status block's totals. Mutation-check every non-trivial change before
marking it done, and use `cp` backups rather than `git checkout` to restore (UR12.1, UR12.5).
