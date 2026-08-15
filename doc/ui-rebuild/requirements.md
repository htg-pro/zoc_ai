# Requirements Document — UI_Rebuild

## Introduction

Zoc AI (v0.0.2) ships as a Tauri v2 desktop binary with a working three-process
architecture, a complete chat runtime, an encrypted secret vault, a model downloader, a
plugin host, and semantic search. It does not look like it. Fourteen screenshots in
`current_disgn/` show flat assistant prose, a 510×250 first-run card floating over a
dimmed inert app, a settings surface that is mostly navigation, three MCP servers in a
permanent error state, and four separate places where the interface asserts something
untrue about its own state.

This document specifies the work to make the product's surface match its substance, and
to give it a reason to be chosen over Cline, Cursor, Zed and Continue. It is written
against a verified working tree, not against the screenshots alone, because the dominant
failure mode on this feature is rebuilding something that already works: the chat
panel's markdown pipeline was complete and correct while one missing CSS block made every
answer render as undifferentiated text, and all three MCP servers were fully implemented
while a build step silently bundled none of them.

Scope is delivered in three waves. **W1 — Truth** is the shipping gate for this week's
release: the surface must not state anything false, and the chat must read as prose.
**W2 — Product** is first-run, settings durability, the overlay editor, and the brand
system: the difference between a demo and a product. **W3 — Reason to choose** is the
four capabilities no competitor ships together — provenance, enforced offline, worktree
isolation, model routing.

Requirement ids are `UR<n>.<m>`, where `<n>` is the numbered requirement below and `<m>`
is one of its acceptance criteria — `UR1.6` is UR1's sixth criterion. Where a requirement
has sub-requirements the id gains a level, so `UR2.5.3` is UR2, sub-requirement 5,
criterion 3. `tasks.md` cites these ids and nothing else, so every criterion is traceable
to the task that satisfies it and back.

Source files under `apps/frontend/src/features/chat/`
and `apps/agent-runtime/src/` must carry the literal line
`Feature: zoc-agent-chat-rebuild` plus one `R<n>.<m>` / `task <n>.<m>` / `Property <n>`
identifier, because `scripts/traceability.py` guards those two trees on that exact
string. This document's `UR` prefix keeps its own ids distinguishable in prose without
colliding with the marker the gate requires.

TypeScript / React 18 / TSX for `apps/frontend` and `apps/agent-runtime`, Rust for
`apps/desktop`, Python for `services/` and `packages/shared-types`' Pydantic source.

## Status

| Wave                  | Requirements             | State                                    |
| --------------------- | ------------------------ | ---------------------------------------- |
| W1 — Truth            | UR1, UR2                 | done except **UR2.5**, which is blocking |
| W2 — Product          | UR13, UR3, UR4, UR5, UR6 | **UR13 done**; the rest specified        |
| W3 — Reason to choose | UR7, UR8, UR9, UR10      | specified                                |
| Cross-cutting         | UR11, UR12               | specified                                |

UR13 leads W2 despite its number: it arrived with the design canvas (fact 17) after UR3–UR6
were written, and it is the one W2 item that changes what the user sees on launch rather
than what they see after navigating somewhere.

## Glossary

Terms carried over from `.kiro/specs/zoc-agent-chat-rebuild/requirements.md` keep their
meaning there — **Chat_Surface**, **Agent_Runtime**, **Workspace_Services**,
**Desktop_Core**, **Secret_Vault**, **Message_Part**, **Run**, **Session**, **Hunk**,
**Permission_Mode**, **Conversation_Mode**, **Capability**, **Build_Gate**. New terms:

- **Markdown_Body**: `apps/frontend/src/features/chat/markdown/MarkdownBody.tsx`, the
  component that turns assistant text into DOM under the `.zoc-markdown` class.
- **Preflight**: Tailwind's base reset, enabled by `@tailwind base` at
  `apps/frontend/src/styles/globals.css:3`. It is the cause of UR1, not a participant in
  the fix.
- **Token_Set**: the two-layer custom-property system in `globals.css` — shadcn semantic
  tokens consumed as `hsl(var(--token))`, and the `--zoc-*` set that owns the chat
  surface's colour, type scale and radii.
- **Diff_Part**: the `DiffPart` Message_Part carrying one file's hunks for review.
  Declared in the wire schema, emitted by nothing (UR2.5).
- **Review_Tally**: `reviewTally` in
  `apps/frontend/src/features/chat/review/hunk-selection.ts`, the single derivation
  behind both the footer count and the number beside Apply.
- **Wizard_Machine**: the pure six-step model in
  `apps/frontend/src/features/onboarding/wizard-steps.ts` — step order, `canAdvance`,
  `CommitEffect[]` reducers, `reduceSidecarWait`. Presentation changes around it; it does
  not change.
- **Model_Catalog**: the in-app Hugging Face GGUF downloader specified in
  [`../requirements.md`](../requirements.md) and shipped at `lib/model-catalog.ts` +
  `apps/desktop/src/model_catalog.rs`. Gated by **Catalog_Toggle**.
- **Catalog_Toggle**: the `catalogEnabled` setting, **off by default**, checked by every
  network-touching catalog command.
- **Settings_Registry**: `apps/frontend/src/lib/settings.ts` — a pure, dependency-free
  registry of `SettingSpec` records with `default < user < workspace` resolution and a
  pub/sub. Eight settings, two categories, behind a fifteen-entry nav.
- **Settings_Store**: the persistence adapter behind the Settings_Registry. Today
  `localStorage`; UR4.2 moves it to disk.
- **Overlay_Editor**: a floating Monaco surface over the workspace, distinct from the
  docked editor pane, mounting the same editor instance stack.
- **Brand_System**: the Zoc AI mark (`features/chat/brand/ZocMark.tsx`, four variants,
  16 px legibility floor), the violet `--zoc-agent` accent, and the type and motion rules
  that make one product out of the surfaces.
- **Provenance_Ledger**: the durable per-workspace record binding an applied edit to the
  Run, model, mode and prompt that produced it (UR7).
- **Offline_Gate**: the single enforcement point that refuses non-loopback egress when
  offline mode is on (UR8).
- **Worktree_Run**: a Run executing in its own `git worktree` under `.zoc/worktrees/`
  (UR9).
- **Model_Pool**: more than one resident local model, each supervised on its own port
  (UR10).
- **Release_Gate**: `pnpm check && pnpm test && pytest scripts/tests && cargo test
--workspace`, plus a manual pass of the four flows in UR11.

## Assumptions

Recorded so the design and task phases can challenge them explicitly rather than inherit
them silently.

- **A1 — Dark only.** The Token_Set is dark-only and no reference in `new_disgn/` asks
  for a light theme. A light theme would double every contrast pair Property 50 asserts.
  Out of scope.
- **A2 — No new UI dependency.** The 22 primitives in `components/ui/`, `lucide-react`,
  `motion`, `sonner`, `cmdk`, `fuse.js` and `react-resizable-panels` cover every surface
  specified here. `@tailwindcss/typography` is specifically forbidden: `prose` ships its
  own colour and size scale, which would either override the `--zoc-*` tokens or need
  overriding element by element.
- **A3 — The reference set is a target, not a spec.** `new_disgn/` holds five LM Studio
  captures and two VS Code/Copilot captures. They establish the _level_ — full-bleed
  first-run, one decision per screen, a CTA that states its own consequence, grouped
  settings cards with status chips, a floating peek editor. They are not a pixel contract,
  and Zoc AI's own mark and violet carry the identity (A6).
- **A4 — Motion budget.** Transform and opacity only, no layout-thrashing properties,
  `prefers-reduced-motion` honoured through the existing `lib/reduced-motion.ts`. New
  surfaces reuse `resolveMotionVariant` and `useMotionBudgetProps` rather than declaring
  their own transitions.
- **A5 — Accessibility target.** Keyboard-first operation, one labelled error region per
  surface, focus returned to the invoker when an overlay closes. Full WCAG conformance is
  not claimed; conformance claims require manual assistive-technology testing outside this
  spec.
- **A6 — Brand continuity.** The Zoc mark and `--zoc-agent: #8b7cf6` are the identity.
  Nothing here introduces a second accent, and violet is not spent on ordinary chrome —
  R17.2's rule that ember means "blocked on you" and nothing else generalises: an accent
  used everywhere signals nothing.
- **A7 — The catalog is off by default.** Catalog_Toggle defaults off (`../tasks.md`
  Phase 7), so every surface that reaches for the Model_Catalog has two shapes. A surface
  that renders a download control which then refuses is worse than one that never offered
  it.
- **A8 — Rust gate is red before this work.** `cargo clippy` and `cargo fmt --check` fail
  on files nobody here touches. Compare test totals (267 at the time of writing), not gate
  colour. Fixing the pre-existing Rust lint debt is not in scope and must not be bundled
  into a UI change.
- **A9 — Settings grow by wiring, not by listing.** The Settings_Registry is deliberately
  limited to settings that do something real. Padding it to fill a fifteen-entry nav
  produces controls that lie, which is the class of defect UR2 exists to eliminate.
- **A10 — Ship W1, then iterate.** The release this week carries W1 only. W2 and W3 are
  each independently shippable and land after. A half-built W2 surface in the release is
  worse than the current one, because the current one is at least consistent.

## Verified ground truth

Verified against `main` plus the working tree on 2026-08-11. Each line is a fact a
requirement below depends on; a reader who doubts a requirement should re-check the fact
rather than re-derive it.

1. `.zoc-markdown` had **exactly one** rule in 637 lines of `globals.css` — line 527, a
   streaming-caret `display: inline` tweak — while `@tailwind base` (line 3) resets
   headings to `font-size: inherit; margin: 0`, `ul`/`ol` to `list-style: none` with no
   padding, and strips table borders. `MarkdownBody.tsx:111` emits bare elements under
   that class. `react-markdown@10.1.0` is installed and working, with `repair.ts` closing
   truncated fences mid-stream and `highlight.ts` borrowing `monaco.editor.colorize`.
2. `vitest.config.ts` sets `css: false`, so jsdom loads no stylesheet and
   `getComputedStyle(h1).fontSize` returns `""` for every element.
3. "That run is not active, so there is nothing to approve." is minted by the **runtime**
   at `apps/agent-runtime/src/http/permission-routes.ts:102`, with code
   `run_not_found`. It is not greppable in the frontend.
4. The shipped `zoc-studio-agent --mcp-server docs` exits 1 with
   `ModuleNotFoundError: No module named 'mcp_servers'`. `mcp_servers` lives at
   `services/mcp_servers/` with a valid `__init__.py`; the build venv's `sys.path`
   carried `services/gateway/src` but not `services/`, so
   `--collect-submodules mcp_servers` resolved nothing and returned an empty list without
   erroring. `launch.py:70` allowlists exactly `web_search`, `docs`, `git_history`.
5. `declare_complete` carries no `execute` by design (`tools/registry.ts:372-386`); its
   absence is what makes `hasToolCall` fire. Nothing settled the call, and
   `transcript-model.ts`'s `toolStateOf` maps an unsettled call to `running`.
   `RunDriver.forceClose` drains in-flight tools, but only on the cancel-grace path — on a
   normal end `streamRun` has already written the terminal lifecycle inside the stream and
   `SeqFraming` shuts on it.
6. `transcript-model.ts:307` reads `durationMs: numberOf(meta.durationMs) ?? 0`. No
   producer in `apps/agent-runtime` set that field.
7. `writer.diff()` exists at `apps/agent-runtime/src/agent/writer.ts:389`, keyed
   `${planId}:${path}`, with **zero callers**. `composition.ts:251` wires only
   `writePlan`. Review_Tally counts Diff_Parts, so its total is structurally zero.
8. `wizard-steps.ts` models six steps (`welcome → workspace → model → hardware →
telemetry → ready`) with `MODEL_DOWNLOADS` at lines 27-47 pointing at three
   huggingface.co URLs. `OnboardingWizard` is mounted from `App.tsx:96`, gated on
   `!cfg.first_run_done` from `desktopConfigGet()`; the flag is Rust-side
   (`apps/desktop/src/workspace.rs:142`). 19 tests cover the machine.
9. `lib/settings.ts` holds **8** `SettingSpec` records in **2** categories (Editor,
   Agent); `SettingsView.tsx:57` lists **15** nav entries. Persistence is `localStorage`
   (`lib/settings.ts:169`).
10. `apps/desktop/src/secrets.rs` implements three tiers — OS keychain with a durability
    probe, an XChaCha20-Poly1305 vault under an Argon2id key at
    `~/.zoc-studio/secrets.vault`, then in-memory degraded mode. The banner in every
    screenshot proves the probe fires and tier 2 is not reached.
11. `Shell.tsx` composes the IDE as `TopBar` + `ActivityBar` + resizable `SidePanel` /
    center / right panels + `BottomDock` + `StatusBar` over
    `react-resizable-panels`. `features/editor/` is docked-only; there is no overlay host.
12. `llama_server.rs:40` declares `const PORT: u16 = 8080` and the supervisor guarantees
    one live process.
13. `grep worktree` across `apps/` and `crates/` matches only git-status terminology in
    `apps/desktop/src/git.rs`.
14. `apply-receipt.ts` records applied files and a checkpoint id and carries **no**
    model, run or prompt field.
15. Outbound hosts: `model_catalog.rs:35,40` (huggingface.co), cloud provider adapters,
    MCP servers, the Tauri updater, and the web-search tool. Only the catalog is gated.
16. `tauri.conf.json` already declares `productName` and window `title` as "Zoc AI" at
    HEAD. The "Zoc-Studio" title in the screenshot is the installed 0.0.2 build.
17. `new_disgn/index.html` (409 kB, self-contained, added 2026-08-11) is a **23-artboard
    redesign canvas** at 1440×900 — six bands: first run (`ob-01`…`ob-06`), the assistant
    (`ch-01`…`ch-03`), the workbench (`wb-01`), an agent run and its approval gate
    (`ag-01`, `ag-02`), review and sessions (`rv-01`, `se-01`), and nine settings panes
    (`st-01`…`st-09`). Its `:root` palette is **the app's own**: `--bg #0b0e14`,
    `--surface #131318`, `--raised #1a1a21`, `--accent #9b6af1` are byte-identical to
    `--zoc-bg`, `--zoc-panel`, `--zoc-elev-2` and `--zoc-agent-strong` in `globals.css`.
    Nothing in the colour system is up for renegotiation; the canvas is a **layout and
    copy** authority, not a palette proposal. `new_disgn/index.png` is its render, and the
    remaining PNGs there are competitor references (LM Studio 0.4.20, a Copilot-style
    agent panel), not Zoc screenshots.

## Requirements

### UR1 — Assistant answers read as formatted prose (W1) · DONE

**User Story:** As a user reading an answer, I want headings, lists, tables and quotes to
look different from body text, so that I can scan a long answer instead of reading every
word of it.

Ground truth: facts 1 and 2.

#### Acceptance Criteria

1. WHEN an assistant answer contains a heading, THE Chat_Surface SHALL render it at a
   larger font size than the surrounding body text, and SHALL render `h1` larger than
   `h2` larger than `h3`.
2. WHEN an assistant answer contains an unordered or ordered list, THE Chat_Surface SHALL
   render its markers and its indentation, restoring what Preflight removes.
3. WHEN an assistant answer contains a table, THE Chat_Surface SHALL render cell borders
   and a distinguished header row.
4. WHEN an assistant answer contains a blockquote, THE Chat_Surface SHALL mark it with a
   rule in `--zoc-agent` and SHALL set its text to `--zoc-text-secondary`.
5. THE Chat_Surface SHALL derive every value in the typography block from an existing
   `--zoc-*` token, and SHALL NOT add a styling dependency.
6. WHILE a Run is streaming and the answer's last block is a paragraph, THE Chat_Surface
   SHALL keep the streaming caret on that paragraph's last line. No rule added under
   `.zoc-markdown` SHALL declare `display`, because the caret rule precedes the block at
   equal specificity and would lose on source order.
7. WHEN the typography rules are removed or weakened, THE Build_Gate SHALL fail. An
   assertion over `getComputedStyle` SHALL NOT be used to satisfy this criterion, because
   fact 2 makes it vacuous; the stylesheet SHALL be parsed instead.
8. THE typography check SHALL assert relations rather than pinned pixel values, so a
   future adjustment is a one-file edit rather than a two-file edit.

### UR2 — The interface never asserts something untrue (W1)

Seven defects, each a correctness requirement rather than a cosmetic one: in every case
the interface stated something false about its own state.

#### UR2.1 Approval retraction · DONE

**User Story:** As a user, I want an approval prompt to disappear when there is nothing
left to approve, so that I am never asked to decide something no longer decidable.

Ground truth: fact 3.

1. WHEN the user submits a decision and the Agent_Runtime answers `run_not_found` or
   `decision_window_expired`, THE Chat_Surface SHALL retract the request and SHALL NOT
   render an error beneath a still-live Approve control.
2. WHEN the user submits a decision and the Agent_Runtime fails for any other reason, THE
   Chat_Surface SHALL keep the request and SHALL state the reason in an assertive live
   region.
3. THE Chat_Surface SHALL send at most one decision per request however many times a
   control is pressed.

#### UR2.2 Every bundled MCP server starts in a packaged build · DONE

**User Story:** As a user, I want the MCP servers the app advertises to actually run, so
that the tools they provide are available.

Ground truth: fact 4.

1. WHEN the packaged sidecar is invoked as `--mcp-server <name>` for any allowlisted
   name, THE binary SHALL start that server rather than raising `ModuleNotFoundError`.
2. THE bundle step SHALL derive PyInstaller's `--paths` and the build subprocess's
   `PYTHONPATH` from one list, so the two cannot drift.
3. THE bundle step's smoke test SHALL start each server as a real process with stdin at
   EOF and SHALL require exit code 0. A `--help` invocation SHALL NOT be accepted as
   evidence, because it returns before the dynamic import and is the one path incapable of
   catching this class of defect.
4. WHEN a module is present in `services/mcp_servers/` but absent from the launcher's
   allowlist, THE bundle step SHALL fail.

#### UR2.3 Every tool row states its duration · DONE

**User Story:** As a user, I want to see how long each tool call took, so that I can tell
a slow step from a fast one.

Ground truth: fact 6.

1. WHEN a tool call settles, THE Agent_Runtime SHALL attach the elapsed milliseconds from
   `tool-input-available` to settlement, measured by the runtime, since the renderer has
   no clock.
2. THE Agent_Runtime SHALL attach the duration without overwriting the error taxonomy a
   failed call already carries.
3. WHEN a settlement arrives for a call whose start was never observed, THE Agent_Runtime
   SHALL omit the duration rather than report one measured from nothing.

#### UR2.4 No finished Run leaves a tool row running · DONE

**User Story:** As a user, I want a completed Run to look completed, so that I do not wait
on a step that already finished.

Ground truth: fact 5.

1. WHEN a Run ends because the completion tool was called, THE Agent_Runtime SHALL emit a
   settlement for that call.
2. THE settlement SHALL be written while the stream is open, because the terminal
   lifecycle shuts the sequence framing and anything written later is dropped.
3. THE settlement SHALL read as success, not as an abandonment error: the call did what it
   exists to do.

#### UR2.5 Hunk review is reachable · PRODUCER DONE

**User Story:** As a user reviewing a proposed change, I want to accept the hunks I want
and apply them, so that the review surface is a decision rather than a display.

Ground truth: fact 7. This is not the counter mismatch it looks like in a screenshot: the
Review_Tally is correct about an empty input, and no Diff_Part is ever emitted, so the
entire review-and-apply path is unreachable and `workspace_apply_hunks` cannot be driven
from the UI at all. The per-file "1 hunk" in the card header is read from the plan part's
own `hunkCount`, which is why the two numbers disagree.

**Criterion 1 was written against an assumption the schema refuses**, and is corrected
here rather than quietly reinterpreted in the code. `PlanFile` carries `path`, `action`,
`rationale`, `addedLines`, `removedLines` and `hunkCount` — and no content. A plan states an
intention; it does not carry the new bytes, so at plan time there is nothing to diff. The
content exists exactly once, in `workspace_apply_hunks`'s `files[].unifiedDiff`, and that
call is gated. So the emission point is that call, immediately **before** its gate, which is
still the moment the reviewer is being asked to decide — and is the only moment the diff both
exists and can still inform the decision. See designs §3.5.

1. WHEN the Agent_Runtime is about to seek approval for a mutation, THE Agent_Runtime SHALL
   emit one Diff_Part per file in that call **before** the write gate resolves, because the
   reviewer needs the hunks to answer the question the gate is waiting on.
2. THE Agent_Runtime SHALL derive each Diff_Part's hunks from the unified diff the call
   carries, and SHALL NOT introduce a differ: the diff already exists as text, so what is
   needed is a parse and not a comparison.
3. THE Agent_Runtime SHALL mint hunk ids that are stable across a re-emission of the same
   proposal. An id derived from ordinal position alone SHALL NOT be used, because a
   decision recorded before a re-emission would then silently apply to a different hunk.
   A change to one hunk SHALL change exactly that hunk's id — which rules out hashing the
   `@@` header, whose `newStart` moves whenever an earlier hunk changes size.
4. THE hunk ids SHALL round-trip unchanged through the Review_Tally's decision map and
   into `workspace_apply_hunks`.
5. WHEN a file in the call carries no hunks — a pure rename — THE Agent_Runtime SHALL emit
   it as a Diff_Part with an empty hunk list, and THE Chat_Surface SHALL present it as one
   file-level decision, so the change is still reviewable.
6. WHEN a file's on-disk content no longer matches the diff's basis, THE Chat_Surface SHALL
   count it as stale and SHALL NOT count it as an available decision. THE Agent_Runtime
   SHALL carry the basis it was given and SHALL NOT assert freshness it has not measured.
7. THE footer count and the number beside Apply SHALL be one derivation. The Review_Tally
   SHALL NOT be modified to compensate for a missing producer.
8. WHEN at least one hunk is accepted, THE Chat_Surface SHALL enable Apply, and applying
   SHALL produce an apply receipt naming exactly the files written. **Still open:**
   `ChatPanelHost` supplies no `ReviewSurface`, so partial apply has no handler behind it
   even now that the hunks arrive. The gate's own approve/reject decides the whole call.

#### UR2.6 One failure states itself once · DONE

**User Story:** As a user hitting an error, I want to read it once, so that I am not left
wondering whether two messages describe two problems.

1. WHEN a step's operation fails, THE surface SHALL render the reason in exactly one
   region on that step.
2. THE region that owns a recovery control SHALL be the region that carries the message.
3. A hint explaining why an advance control is disabled SHALL NOT restate a failure that
   does not disable it.

#### UR2.7 The window names the product · DONE (already correct)

1. THE application window SHALL be titled "Zoc AI". Verified already true at HEAD (fact
   16); the screenshot was the installed 0.0.2 build. No change required.

### UR3 — First run is a product, not a dialog (W2) · FRAME DONE

**User Story:** As a new user, I want the first run to feel like the beginning of the
product rather than a dialog blocking a dead app, and I want to get a working model
without leaving the app.

Ground truth: fact 8. The reference (`new_disgn/Screenshot_20260808_102941.png`,
`103010.png`) is full-bleed, one decision per screen, a CTA carrying its own consequence
("Download gemma-4-e4b · 6.33 GB"), and a quiet "Skip for now" beneath it.

#### Acceptance Criteria

1. WHEN first run begins, THE Chat_Surface SHALL present each step as a full-viewport
   surface rather than a card over the application.
2. THE step indicator SHALL name the step the user is on. Five anonymous segments SHALL
   NOT be used, because a progress bar that cannot be read tells the user only that there
   is more.
3. THE Wizard_Machine SHALL be unchanged: step order, `canAdvance` gating, the commit
   effect lists and their order, and the sidecar-readiness reducer. The 19 existing tests
   SHALL pass unmodified.
4. THE first-run surface SHALL present exactly one error region per step (UR2.6
   generalised).
5. WHILE the Catalog_Toggle is on, THE model step SHALL let the user search, choose a
   quantisation, download, watch progress with bytes and ETA, cancel, and resume — driven
   by the Model_Catalog already in the app rather than by a link to a browser.
6. WHEN a download completes, THE model step SHALL register it through the existing local
   model path, not a parallel store.
7. THE hardware step's existing recommendation SHALL be actionable as a one-click default
   on the model step.
8. WHILE the Catalog_Toggle is off — the default — THE model step SHALL present the manual
   `.gguf` picker and SHALL state that the catalog is disabled and where to enable it. It
   SHALL NOT render a download control that would refuse.
9. THE first-run flow SHALL be re-runnable from Settings, so a user who skipped a step can
   complete it later.
10. WHEN the user skips every optional step, THE application SHALL reach a usable state
    and SHALL say what is still unconfigured.

### UR4 — Settings are durable, honest and legible (W2)

**User Story:** As a user, I want my settings and my API keys to still be there tomorrow,
and I want a settings screen where every control does something.

Ground truth: facts 9 and 10.

#### Acceptance Criteria

1. WHEN the application is restarted, THE Settings_Store SHALL return every previously
   written value.
2. WHEN the browser storage backing the renderer is cleared, THE Settings_Store SHALL
   still return every previously written value, because a desktop application's settings
   are not browser state.
3. THE Settings_Store SHALL write user-scope values to the application config directory
   and workspace-scope values to `.zoc/settings.json` in the workspace, so the Rust side
   can read them.
4. THE Settings_Registry's `SettingSpec` shape and its `default < user < workspace`
   resolution SHALL be unchanged. Only the persistence adapter behind it moves.
5. THE Settings_Store SHALL retain a `localStorage` fallback for environments with no
   Tauri host, so the existing test suite and the Ladle stories keep running.
6. WHEN a section is rendered, THE surface SHALL present each setting as a labelled row
   carrying its description, its setting id, and a right-aligned control, grouped into
   cards by category.
7. THE surface SHALL render sections generically from the Settings_Registry. A section
   that bypasses the registry to hand-build controls SHALL NOT be added, because it is how
   a control comes to exist with nothing behind it.
8. THE Settings_Registry SHALL grow only alongside the code that reads each new setting.
9. WHEN a section has no wired functionality, THE surface SHALL say so plainly rather than
   render a control that does nothing.
10. WHEN a secret is stored and the application exits, THE Secret_Vault SHALL still hold
    it on next launch. The three-tier vault already exists; this criterion is about
    reaching tier 2, not about new cryptography.
11. WHILE a degraded secret tier is in use, THE surface SHALL name the active tier, state
    the consequence, and offer the one action that would improve it.
12. WHEN a durable tier is reached, THE degraded-tier banner SHALL disappear.

### UR5 — The workspace surfaces look finished (W2)

**User Story:** As a user, I want to peek at a file without rearranging my layout, and I
want the Extensions screen to look like the working plugin host it is.

Ground truth: facts 11 and the existing plugin host.

#### Acceptance Criteria

1. WHEN the user opens a file as a peek, THE Overlay_Editor SHALL present it floating over
   the workspace with its own title bar, an expand control and a close control.
2. THE Overlay_Editor SHALL mount the existing editor component. A second editor instance
   SHALL NOT be introduced, because the editor is already the heaviest thing in the bundle
   and two instances would give two sources of truth for one dirty buffer.
3. WHILE the Overlay_Editor is open, THE surface SHALL trap focus within it, SHALL close on
   `Escape`, and SHALL return focus to the control that opened it.
4. WHEN the Overlay_Editor holds unsaved changes, closing it SHALL NOT discard them
   silently.
5. THE Extensions section SHALL present installed plugins with version, enable/disable,
   uninstall, and host logs — the operations the host already performs.
6. THE Extensions section SHALL state, per contribution point, whether it actually
   activated. A manifest that declares a command the host never registered SHALL be
   visible as such.
7. Every text-on-background pair introduced by UR3, UR4 and UR5 SHALL satisfy the contrast
   thresholds the existing token property test asserts.

### UR6 — One brand, applied consistently (W2)

**User Story:** As someone deciding whether to trust this app, I want it to look like one
product built by people who care, not like four screens assembled from different kits.

Ground truth: the mark exists with four variants and a documented 16 px legibility floor;
`--zoc-agent` is the single accent; the type scale and radii are already tokens.

#### Acceptance Criteria

1. THE Zoc mark SHALL appear on the first-run surface, in the chat header, and in the
   About section, at a size drawn from the mark's own documented set.
2. THE mark SHALL remain legible at its 16 px floor. A variant SHALL NOT be scaled below
   it.
3. THE accent `--zoc-agent` SHALL be reserved for agent-authored content, the primary
   action on a surface, and the active state of a control. It SHALL NOT be applied to
   ordinary chrome, because an accent used everywhere signals nothing.
4. Ember SHALL continue to mean "blocked on you" and nothing else.
5. Every heading, body, label and metadata string in a surface built under UR3–UR5 SHALL
   take its size and leading from the Token_Set's type scale rather than a literal.
6. Every radius SHALL derive from the existing radius tokens.
7. Every new motion SHALL animate transform or opacity only, SHALL honour
   `prefers-reduced-motion` through the existing helper, and SHALL come from the shared
   variant resolver rather than a local transition.
8. THE primary action on any surface SHALL state its consequence in its own label where a
   consequence exists — a size, a count, a destination — rather than a bare verb.
9. WHEN the same concept appears on two surfaces, it SHALL use one word. A "workspace" is
   not a "project" three screens later.

### UR7 — Code provenance ledger (W3)

**User Story:** As a developer whose repository now contains agent-written code, I want to
ask of any line which Run wrote it, with which model, under which prompt — and get an
answer months later.

Ground truth: fact 14. No competitor in this class ships this, and the local-first
architecture is what makes it possible: the Runs, transcripts and checkpoints are already
on the user's machine.

#### Acceptance Criteria

1. WHEN an apply writes a file, THE Provenance_Ledger SHALL record the run id, the model
   id, the Conversation_Mode, a hash of the prompt that produced the plan, and a
   timestamp, for each path written.
2. THE Provenance_Ledger SHALL persist per workspace and SHALL survive an application
   restart. A record held only in renderer memory SHALL NOT satisfy this requirement.
3. THE Provenance_Ledger SHALL be append-only in normal operation, so a later run cannot
   quietly rewrite the history of an earlier one.
4. THE Provenance_Ledger SHALL join the existing checkpoint record by checkpoint id, so
   provenance and rollback describe the same event rather than two overlapping accounts.
5. WHEN the user asks for the provenance of a path, THE surface SHALL name the Run, the
   model and the time, and SHALL offer the transcript of that Run.
6. THE Provenance_Ledger SHALL be exportable as a report over a path or the whole
   workspace.
7. THE application SHALL offer, and SHALL NOT impose, a commit trailer attributing
   agent-authored commits.
8. No provenance record SHALL leave the machine.
9. WHEN a file is edited outside the application, THE surface SHALL NOT claim the agent
   wrote the changed lines. A record whose basis no longer matches disk SHALL be reported
   as superseded.

### UR8 — Enforced offline mode (W3)

**User Story:** As a user who chose a local-first tool, I want a switch that provably stops
this application talking to anything but my own machine, and I want to be able to check
that claim rather than trust it.

Ground truth: fact 15. The README already claims "local-first"; today nothing enforces it.

#### Acceptance Criteria

1. WHEN offline mode is on, THE application SHALL refuse every outbound request except to
   the configured local model endpoint and loopback.
2. THE refusal SHALL be enforced at one central point on the Rust side, so the guarantee
   does not depend on each call site remembering it.
3. WHILE offline mode is on, THE Agent_Runtime SHALL omit network-shaped tools from the
   Run's tool registry rather than register tools that will fail, because a tool that
   exists and refuses wastes a step and confuses the model.
4. THE application SHALL expose the effective allow-list, so a user can inspect the claim.
5. THE guarantee SHALL be enforced by an automated test that drives every networked
   surface — catalog, provider adapters, MCP, updater, web search — and asserts refusal.
   **A documented guarantee with no such test does not satisfy this requirement.**
6. WHEN the host has no network at all, no surface SHALL hang; each SHALL state that it is
   offline within a bounded time.
7. WHEN offline mode is turned off, THE application SHALL restore normal behaviour without
   a restart.
8. THE offline setting SHALL be readable from an environment variable, so it can be
   asserted in a packaged build and in CI.

### UR9 — Parallel agents in isolated worktrees (W3)

**User Story:** As a user with two independent tasks, I want two agents working at once
without them overwriting each other's files.

Ground truth: fact 13. Runs share one workspace today, so two concurrent write paths
would collide.

#### Acceptance Criteria

1. WHEN the user starts a Run with isolation requested, THE application SHALL create a git
   worktree under `.zoc/worktrees/<runId>` and SHALL execute that Run against it.
2. WHILE two isolated Runs execute, THE application SHALL NOT let them write the same path
   in the same checkout.
3. WHEN an isolated Run completes, THE surface SHALL present its diff against the base
   branch for review before anything merges back.
4. WHEN the user abandons an isolated Run, THE application SHALL remove its worktree and
   SHALL leave the main checkout untouched.
5. THE isolation SHALL respect the existing slot admission rather than introduce a second
   concurrency limit.
6. WHEN the workspace is not a git repository, THE application SHALL degrade to
   single-checkout behaviour and SHALL say why isolation is unavailable.
7. WHEN a merge back conflicts, THE surface SHALL present the conflict rather than resolve
   it silently.

### UR10 — Model routing (W3)

**User Story:** As a user running local models, I want a small fast model to handle summaries
and commit messages while a large one does the reasoning, without managing that by hand.

Ground truth: fact 12 — one hardcoded port, one live process.

#### Acceptance Criteria

1. THE application SHALL support more than one resident local model, each supervised on a
   dynamically allocated port.
2. THE application SHALL map a task class to a model by policy, covering at minimum
   summarisation, commit-message generation, and the main reasoning loop.
3. THE surface SHALL show, per task, which model ran it and how long it took, so the
   routing is auditable rather than magic.
4. THE user SHALL be able to pin a model and override the policy for a Session.
5. WHEN available memory cannot hold a requested residency, THE supervisor SHALL refuse it
   and SHALL name the model it would have to evict.
6. THE existing single-model behaviour SHALL remain the default, so a user who wants one
   model keeps one process.

### UR11 — Release readiness (cross-cutting, gates this week's publish)

**User Story:** As the person publishing this, I want to know the thing I ship works on a
machine that has never run it, not just on the machine that built it.

The three open items in [`../tasks.md`](../tasks.md) (8.4, 10.4, 12.4) are deliberately
manual and are the same class of check. This requirement states them as a release gate
rather than leaving them as unchecked boxes in another document.

#### Acceptance Criteria

1. THE Release_Gate SHALL pass: `pnpm check`, `pnpm test`, `pytest scripts/tests`, and
   `cargo test --workspace`. Test totals SHALL be compared against the recorded baseline,
   because the Rust lint gate is red on untouched files (A8).
2. WHEN the packaged application is launched on a machine with no prior installation, THE
   first-run flow SHALL complete to a usable state.
3. THE packaged application SHALL start every bundled MCP server (UR2.2), verified against
   the packaged binary rather than a source checkout.
4. THE packaged application SHALL start its inference engine with no manual engine setup.
5. WHEN a model is downloaded, loaded and prompted in the packaged application, THE answer
   SHALL render with the typography of UR1 — the end-to-end path, not the unit test.
6. THE release SHALL carry no surface from W2 or W3 in a partial state (A10).
7. THE release notes SHALL name the defects fixed in UR2, because a user who saw the old
   behaviour needs to know it is gone.

### UR12 — The checks are honest (cross-cutting)

**User Story:** As a reviewer, I want a passing test to mean the behaviour works, because
this repository has shipped four tests that passed while asserting nothing.

#### Acceptance Criteria

1. WHEN a non-trivial change is claimed done, THE Contributor SHALL have broken it
   deliberately and observed the new check fail, then restored it.
2. A check over styling SHALL NOT rely on `getComputedStyle` in the jsdom environment
   (fact 2).
3. A check whose oracle depends on a mock SHALL assert the mock was actually exercised.
4. WHEN an existing assertion legitimately changes shape because new data joined it, THE
   Contributor SHALL extend the assertion rather than loosen it — an exact-shape assertion
   that becomes a partial-shape assertion has stopped guarding the fields it used to guard.
5. THE Contributor SHALL NOT use `git checkout` to undo an experiment in this working
   tree; it has destroyed uncommitted work here. File copies SHALL be used instead.

### UR13 — The Assistant is a surface, not a rail (W2)

**User Story:** As someone opening Zoc AI to get work done, I want the assistant to be the
window rather than a 350-pixel column beside an empty editor, so that the thing I came to
use is the thing I am looking at.

Ground truth: fact 11 (the Shell composes the chat as a _right panel_ over
`react-resizable-panels`), fact 17 (the canvas's `ch-01`…`ch-03`).

The canvas states the case in its own margin note: the assistant is "the surface most
sessions actually start on". At HEAD it was the narrowest pane in the window, next to an
editor whose first frame has no file in it. This requirement is that inversion, and
nothing else: the panel's logic is unchanged and every input it takes is the one
`ChatPanelHost` already supplies.

#### Acceptance Criteria

1. THE Shell SHALL render the Chat_Surface as a main view at full window width, SHALL boot
   into it, and SHALL reach it from the Activity bar and the Command_Palette. WHILE that
   view is the main view, THE Shell SHALL NOT also render the Chat_Surface in the right
   panel — two instances on one Session construct two transports, and their reconnects
   race one stream.
2. THE Chat_Surface SHALL hold its conversation column to one measure token at every
   width, so the surface reads identically in the right panel and at full window width. A
   check over that measure SHALL NOT use `getComputedStyle` (fact 2).
3. WHEN a Session has no messages, THE Chat_Surface SHALL greet by time of day in the
   display type, and SHALL state which model the work will run on and what that means for
   the data — local inference SHALL be stated as staying on the machine, and a cloud model
   SHALL name the provider the prompt is sent to. THE Chat_Surface SHALL NOT make the
   canvas's unconditional "nothing is sent anywhere" claim, which is false for one of the
   two.
4. WHEN a Session has no messages, THE Chat_Surface SHALL offer three openers derived from
   the open workspace, each carrying one line stating what the prompt will do. An opener
   SHALL insert into the composer and SHALL NOT submit.
5. WHILE a Session has no messages, THE Chat_Surface SHALL centre the composer with the
   greeting rather than pinning it to the bottom of an empty window, and SHALL NOT describe
   the first message as a follow-up. THE transcript's scroll geometry SHALL be unchanged by
   whatever mechanism achieves this, because Property 48 measures it.
6. THE Assistant surface SHALL offer the one Session_List (R35.2) rather than a second
   list, and SHALL omit a create control while no workspace root is open.
7. THE Assistant surface SHALL NOT render a navigation entry for a surface this build does
   not have. The canvas's rail lists Agents, Knowledge and Tools; an entry that leads
   nowhere is worse than its absence.

## Out of scope

Each of these was considered and excluded, with the reason, so a later reader does not
re-open it as an oversight.

- **A light theme.** A1. The Token_Set is dark-only and every contrast pair asserted by the
  existing property test would need a second value.
- **Semantic search.** Already shipped: `services/gateway/src/zocai_gateway/workspace_index.py`
  runs `bge-small-en-v1.5` at 384 dimensions with a hash-embedding fallback, wired to the
  search panel's semantic mode.
- **LAN session sharing.** Already shipped at `apps/desktop/src/share.rs`, token-gated and
  read-only by construction.
- **Atomic multi-file writes.** Already shipped at `crates/hotpath/src/transaction.rs`.
- **The Model_Catalog itself.** Specified and built in [`../requirements.md`](../requirements.md);
  UR3 consumes it and does not restate it.
- **Fixing the pre-existing Rust lint debt.** A8. Real work, but bundling it into a UI
  change makes both unreviewable.
- **A cloud sync or account system.** It would contradict UR7.8 and UR8, which are the
  reasons to choose this product.
