# Zoc AI v0.0.3 — the interface tells the truth

Released: 2026-08-11

This release is about the gap between what the app could do and what it looked
like it could do. Six surfaces were rebuilt against a 23-artboard design canvas,
and five defects where the interface asserted something untrue were fixed at the
producer rather than at the symptom.

If you used 0.0.2, the four things below are the ones you saw go wrong.

## Fixed: the interface no longer states something untrue

**Assistant answers render as prose again.** Headings, lists, tables and
blockquotes were being flattened to plain text. Nothing was wrong with the
markdown pipeline — `react-markdown`, mid-stream fence repair and Monaco-backed
code highlighting were all in place and correct. Tailwind's Preflight was
removing the block typography and nothing put it back. The `.zoc-markdown` block
is that CSS, derived entirely from existing tokens, with no new dependency.

**Change review works.** A proposed change showed "0 of 0 hunks" beside a header
saying "1 hunk", and Apply was permanently disabled behind "select at least one
hunk". The counter was never wrong: nothing in the runtime emitted the diff
parts it was counting, so the entire review path was unreachable and the
`workspace_apply_hunks` tool could not be reviewed before it ran. The producer
now exists — you see the real hunks, with their line numbers, at the moment the
approval is asked for.

**An approval you cannot answer disappears.** Deciding on a request whose run had
already finished left "This request was already decided" under a live Approve
button. The sentence came from the runtime; the dock now retracts the request
instead of asking you to decide something undecidable.

**A finished run stops spinning.** A run that ended by calling the completion
tool left its indicator running for ever, because that call has no executor and
therefore never settled. The runtime now settles it inside the stream, where the
terminal lifecycle is written.

**Tool durations are measured.** Every tool row read "—". Each call is now timed
from the same marker the run driver uses for in-flight state, so the two cannot
disagree.

**The bundled MCP servers start.** `--mcp-server docs` exited with
`ModuleNotFoundError` in the packaged build: PyInstaller's `--collect-submodules`
imports the package for real at build time, and `services/` was not on the build
interpreter's path, so it collected nothing and exited 0. The old smoke test
could not have caught it — its `--help` fast path returned before the import.
Each server is now started as a real process and required to exit cleanly.

## New: the Assistant is the app

The chat surface was the narrowest pane in the window, beside an editor whose
first frame contains no file. It is now a full-window view and the one the app
opens into: a session list on the left, one conversation column at a readable
measure, and the same panel — with all of its logic — in the right rail when you
are working in the editor.

- A greeting that knows the time of day, and a line that names the model your
  work will run on and what that means for your data. A local model is stated as
  staying on the machine; a cloud model names the provider your prompt goes to.
- Three openers derived from the open workspace, each saying what it will do
  rather than only what it is called.
- The composer is centred with the greeting instead of pinned to the bottom of an
  empty window, and it stops calling your first message a follow-up.
- `⌘0`, the Activity bar's first entry, or the command palette's
  "View: Show Assistant".

## New: first run looks like the beginning of a product

The setup flow was a 512-pixel dialog with five anonymous progress segments. It
is now full-viewport, with named steps, a check on the ones behind you, and a
running summary of what you have chosen. Every step's own logic — the order, what
each step commits, the sidecar readiness wait — is unchanged.

Setup can also be re-run from Settings → Settings → First-time setup, without
claiming the app was never set up.

## Fixed: settings that did nothing

Appearance held three controls in component state. Reduce motion and density did
nothing at all, and the theme was forgotten on reload. Reduce motion is now a
real preference with three values — follow system, always, never — read by every
animated surface in the app. The theme picker and the density switch are gone,
each with the reason stated where the control used to be: one theme ships and its
contrast pairs are audited against those exact values, and nothing in the app
reads a density value.

A related defect was found while fixing it: in any host without a working
`localStorage` — which includes the test environment — settings silently resolved
to their defaults and every write was a no-op. Storage is now a real backend with
an in-memory fallback, so a saved preference is a saved preference everywhere.

## Known limitations in this release

Named rather than omitted, so a limitation is not mistaken for a bug:

- **Per-hunk apply is not wired.** You review the hunks and approve or reject the
  whole call; accepting a subset needs the selection to travel with the approval
  decision, which is not built yet.
- **On the Assistant view, the Explorer, the bottom dock and the right rail are
  hidden.** The dock's content belongs in a rail beside the conversation column,
  which is the next surface to build. Switching to the editor brings all three
  back.
- **The model catalog is not in first run.** The setup step offers a manual
  `.gguf` picker and links out; in-app download stays in Settings → Models.
- **One theme.** A light theme needs a second measured contrast set.
- **`cargo clippy` and `cargo fmt` are red** on files this release does not
  touch. The test suites are the gate: 1780 frontend tests, 588 runtime tests,
  269 Rust tests, and the packaging suite all pass.

## Verification

```
pnpm check                                    # schema, lint, suppressions, traceability,
                                              # typecheck, dependency policy, cargo check
pnpm test                                     # frontend + agent-runtime
.venv/bin/python -m pytest scripts/tests/ -q  # build and packaging
cargo test --workspace                        # Rust
```

Every non-trivial change in this release was mutation-checked: the change was
deliberately broken, the new assertion was observed to fail, and it was restored.
