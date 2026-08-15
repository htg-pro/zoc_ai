# Skills & Assets — UI_Rebuild

**Feature slug:** `ui-rebuild`
**Companions:** [`requirements.md`](./requirements.md),
[`designs.md`](./designs.md), [`tasks.md`](./tasks.md)
**Related spec (do not duplicate):** [`../requirements.md`](../requirements.md),
[`../design.md`](../design.md), [`../tasks.md`](../tasks.md) — Model_Catalog,
54/57 done. Onboarding consumes it (R3.4); it is not restated here.

This file exists so an implementer does not rebuild what the repo already has.
Every phase in `tasks.md` names the skills it needs and the assets it must reuse.
The single most expensive mistake available on this feature is writing a second
implementation of something already shipped — that is how the chat panel ended up
looking broken while its markdown pipeline was complete and correct.

## 1. Two gate rules that will bite before any code runs

**Traceability.** `scripts/traceability.py` requires every `.ts`/`.tsx` file under
`apps/frontend/src/features/chat/` and `apps/agent-runtime/src/` to carry the
literal line `Feature: zoc-agent-chat-rebuild` plus one identifier
(`R<n>.<m>`, `task <n>.<m>`, or `Property <n>`). The marker is that exact string —
**not** `ui-rebuild`. New files in those two trees must cite the old feature name or
`pnpm traceability` fails. Requirement ids in _this_ spec are written `UR<n>.<m>` to
keep them distinguishable in prose while leaving the gate's `R<n>.<m>` pattern to
the chat-rebuild ids the files must also carry.

**Prettier and lint are enforced.** `pnpm check` runs `schema:check → lint →
lint:suppressions → traceability → typecheck → deps:policy → cargo check`. Rust
`clippy`/`fmt` are **red before this feature starts**, on files nobody here
touches — compare test totals, not gate colour.

## 2. Baseline to regress against

Measured 2026-08-11, after Phases 1–2:

| Suite                    | Files | Tests                             |
| ------------------------ | ----- | --------------------------------- |
| `apps/frontend`          | 248   | 1746                              |
| `apps/agent-runtime`     | 44    | 577                               |
| `cargo test --workspace` | —     | 267 (217 in `zoc-studio-desktop`) |
| `scripts/tests` (pytest) | 7     | all pass                          |

`traceability` reports 269 guarded files clean.

## 3. Assets to reuse — reach for these before writing anything

### 3.0 The design canvas (`new_disgn/index.html`)

23 artboards at 1440×900, self-contained, added 2026-08-11 — read it before building any surface
in `tasks.md`. Its palette **is** this app's palette (`--bg` = `--zoc-bg`, `--accent` =
`--zoc-agent-strong`, and so on), so it is a layout and copy authority, not a colour proposal.
`designs.md` §0 holds the frame-id → surface map and the three claims in it this spec refuses.
Do not open it with `Read` expecting to skim: extract the text (`sed`-strip tags) or read one
frame's markup at a time.

### 3.1 Design tokens (`apps/frontend/src/styles/globals.css`)

Dark-only, Tailwind v3 (`tailwind.config.ts`, `darkMode: ["class"]`). Two layers:
shadcn semantic tokens (`--background`, `--foreground`, `--muted`, `--border`,
`--destructive`, …, consumed as `hsl(var(--token))`) **and** a `--zoc-*` set for the
chat surface: `--zoc-agent: #8b7cf6`, `--zoc-text: #fafafa`,
`--zoc-text-secondary: #c8c8ce`, `--zoc-text-faint: #71717a`,
`--zoc-border: #26262b`, `--zoc-row-bg: #15151a`, plus a type scale
(`--zoc-text-answer: 14px`, `--zoc-leading-answer: 1.6`, `--zoc-text-body: 13px`,
`--zoc-text-meta`, `--zoc-text-label`) and radii derived from `--radius`.

`@tailwindcss/typography` is **not installed and must not be added** — its `prose`
defaults fight this token set. Contrast pairs are property-tested
(`features/chat/__tests__/tokens.property.test.ts`, Property 50) against values
mirrored in `features/chat/tokens.ts`; that mirror is itself checked against the
stylesheet, so a new token needs both sides.

### 3.2 UI primitives (`apps/frontend/src/components/ui/`)

22 shadcn/Radix components already present: `badge card button checkbox collapsible
command dialog dropdown-menu input kbd label popover scroll-area select separator
sheet switch tabs textarea toast tooltip`. Icons are `lucide-react`. Motion is
`motion` (Framer) behind `lib/reduced-motion` — `useReducedMotion`,
`resolveMotionVariant`, `useMotionBudgetProps`. Toasts are `sonner`. Panes are
`react-resizable-panels`. Command palette is `cmdk`. Fuzzy match is `fuse.js`.

**No new UI dependency is needed for any phase in `tasks.md`.**

### 3.3 The editor

Monaco, via `@monaco-editor/react` + `@codingame/monaco-vscode-api@25.1.2` (the
`monaco-editor` specifier is _aliased_ to `@codingame/monaco-vscode-editor-api`).
`features/chat/markdown/highlight.ts` already borrows `monaco.editor.colorize` for
fenced-code highlighting rather than shipping Shiki's grammars a second time — the
popup editor (UR5.1) must reuse the same stack for the same reason.

### 3.4 Settings

`lib/settings.ts` — a pure, dependency-free registry with
`default < user < workspace` resolution and a tiny pub/sub. **8 settings, 2
categories** (Editor, Agent) behind a 15-entry nav (`SettingsView.tsx:57`), deliberately
limited to
settings that do something real. Persistence is `localStorage`
(`lib/settings.ts:169`); UR4.2 moves it to disk and must keep the resolution logic
untouched.

### 3.5 Secrets

`apps/desktop/src/secrets.rs` — a full three-tier vault already exists: OS keychain
(`keyring`, service `ai.zoc.studio`) with a **durability probe**, then an encrypted
app-local vault (`~/.zoc-studio/secrets.vault`, XChaCha20-Poly1305 under an
Argon2id key), then in-memory degraded mode. The banner in every screenshot means
tier 2 is not being reached. UR4.4 is a tier-selection bug, **not** missing crypto —
do not write a new store.

### 3.6 Extensions

`sections/Extensions.tsx` + `lib/plugins.ts` + `PluginMarketplace.tsx` already do
manifest install, enable/disable, uninstall, host logs, and zip artifacts in
workers. UR5.2 is presentation plus an activation audit, not a new host.

### 3.7 Semantic search — already exists

`services/gateway/src/zocai_gateway/workspace_index.py` runs `bge-small-en-v1.5`
(384-dim) with a hash-embedding fallback, wired to `SearchPanel.tsx`'s `semantic`
mode. `crates/hotpath/src/` holds the lexical half (ripgrep-style `search.rs`,
parallel `indexer.rs`, `chunker.rs`) plus `transaction.rs` (atomic multi-file
all-or-nothing writes) and `checkpoint.rs` (`git_checkpoint` **and** a
`CheckpointStore` that records each touched path's pre-apply bytes+mode). Phase 6
builds on these; it does not replace them.

Also present and easy to miss: `apps/desktop/src/share.rs` — token-gated,
read-only LAN session sharing, the only listener that binds beyond loopback.

## 4. Skills matrix

| Phase          | Primary skills                                       | Sharpest hazard                                                          |
| -------------- | ---------------------------------------------------- | ------------------------------------------------------------------------ |
| 1 typography   | CSS cascade, Tailwind Preflight                      | jsdom loads no CSS (`css: false`) — a `getComputedStyle` test is vacuous |
| 2 defects      | Diagnosis across Rust/TS/Python; AI SDK streams      | fixing the symptom the screenshot shows instead of the producer          |
| 3 onboarding   | React state machines, Tauri commands, catalog events | `catalogEnabled` is **off by default**                                   |
| 4 settings     | Tauri fs, scope resolution, keychain tiers           | localStorage fallback must survive for jsdom/Ladle                       |
| 5 popup editor | Monaco lifecycle, focus traps, Radix dialogs         | a second Monaco instance doubles the bundle                              |
| 6.1 provenance | Content hashing, durable local records               | a ledger that cannot survive a restart proves nothing                    |
| 6.2 offline    | Rust egress control, integration testing             | a documented guarantee that is not enforced is worse than none           |
| 6.3 worktrees  | `git worktree`, concurrency, merge UX                | two agents writing one path                                              |
| 6.4 routing    | Process supervision, port allocation                 | `llama_server.rs:40` hardcodes `PORT = 8080`                             |

## 5. Verification skills every phase needs

**Mutation-check before claiming done.** Break the change deliberately, confirm the
new test fails, restore. Four tests in this repo's history passed while asserting
nothing; the local convention is to prove the oracle.

**Never `git checkout` in this tree** to undo an experiment — it has destroyed
uncommitted work here. Use `cp` backups.

**Read the compiled output when the change is CSS.** `pnpm build` emits several CSS
bundles; the app's own rules land in `dist/assets/index-*.css`, not the largest file.

**Run the real app for anything Phase 2 or later.** `apps/desktop/README.md` has the
instructions; `make dev` builds llama.cpp from source on a clean checkout.
