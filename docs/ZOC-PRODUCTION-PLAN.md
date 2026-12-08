# ZOC AI → production: the plan

This is a historical comparison and earlier plan. The approved integrated Linux
workbench implementation and its acceptance gates are now tracked in
[IMPLEMENTATION-STATUS.md](IMPLEMENTATION-STATUS.md). Performance figures and
"Done" entries below are historical claims, not qualification of the current
application, model, engine or hardware.

**Written 2026-08-27.** Derived from a code-level comparison of ZOC AI against two shipping
products in the same category: `locally-uncensored` v2.6.6 (Tauri desktop, 171 commands, 120k LOC)
and `unsloth/studio` (Tauri desktop, 285k LOC, the most mature local-inference backend of the three).

The conclusion up front: **ZOC AI's architecture is sound and its engineering discipline is higher
than either reference.** What it lacks is not structure — it is *depth in four specific
subsystems*. Every gap below has a working implementation in one of the two references that can be
read, understood and ported rather than invented.

---

## 1 · Where ZOC actually stands

Measured, not estimated.

| | ZOC AI | locally-uncensored | unsloth/studio |
|---|---|---|---|
| Desktop shell | Tauri v2 + React 19 | Tauri v2 + React 19 | Tauri v2 + React |
| Tauri commands | ~60 | 171 | — (loopback HTTP) |
| Backend | Node runtime + Python gateway | Rust-only + dev Vite backend | Python FastAPI |
| `llama-server` flags built | **11** | n/a (Ollama/LM Studio) | **~130** |
| Agent tool files | 4 + registry | `builtin-tools.ts` 1440 LOC | 13 modules + 3 subagents |
| Tests | 2471 JS + 391 Rust + 1228 py | 378 files (Rust tests **not in CI**) | 336k LOC of tests |
| Test discipline | **CI gates everything** | lint red since April, non-gating | — |
| Dead UI controls | 17 (self-documented) | few | few |

ZOC's own strengths worth protecting: the three-file Tauri command contract with a guard test, the
adversarial path-jail tests, honest `—` for unavailable readings, `ponytail:` markers on deliberate
shortcuts. Neither reference has anything as rigorous. **Do not regress this to move faster.**

---

## 2 · The four real gaps

### Gap A — Model running is using the slow lever (highest impact)

This is the finding that matters most, and it is measured in unsloth's own source
(`studio/backend/core/inference/offload_planner.py`, header comment):

```
weights spilled, cache resident   71.63 t/s
cache spilled, weights resident    3.24 t/s
```

**22× difference.** ZOC's hybrid mode spends `-ngl N`, which spills whole *layers* — and a layer's
KV cache is allocated on `model.dev_layer(il)`, so spilling a layer drags its cache to host RAM
with it. That is the 3.24 t/s direction. The right lever is `-ot` (override tensor buffer types),
which moves weight tensors without touching layer assignment, so the cache stays on the card.

Concretely missing from `build_server_args`, ordered by impact **on your actual hardware**
(Qwen3-30B-A3B IQ2_XXS, RX 7800 XT 12 GB, 15 GB RAM):

| Flag | Why it matters here |
|---|---|
| `--cpu-moe` / `--n-cpu-moe N` | **Qwen3-30B-A3B is a MoE model.** Keep attention+shared on GPU, route experts to CPU. This single flag is worth more than every other item on this list for your machine. |
| `-ot` tensor overrides | The 22× lever above. Replaces `-ngl N` as the hybrid mechanism. |
| `--cache-type-k q8_0` `--cache-type-v q8_0` | Halves KV VRAM. 8192 ctx → 32k in the same budget. |
| `--fit on` / `--fit-target` | llama.cpp's own auto-fit; a sane fallback before hand-planning. |
| `--tensor-split` `--main-gpu` `--split-mode` | Your iGPU/dGPU case, expressed properly instead of `--device` exclusion. |
| `--jinja` / `--chat-template` | Without it, tool-calling models emit malformed calls. Blocks Gap B. |
| `--model-draft` + `--spec-*` | Speculative decoding, 2–3× tokens/s. |
| `--mlock`, `--no-mmap` | Page-cache and residency control. |
| `--ubatch-size` | Prompt-processing throughput. |
| `--embedding` / `--reranking` / `--pooling` | ZOC runs a *second* llama-server for embeddings; one process can do both. |

**Harvest:** `studio/backend/core/inference/` — `llama_server_args.py` (1784), `offload_planner.py`
(796), `offload_cost_model.py` (273), `offload_layout.py` (320), `llama_admission.py` (930),
`gpu_arbiter.py` (129), `llama_keepwarm.py` (856).

`gpu_arbiter.py` is the smallest and most immediately useful: 129 lines that make chat, diffusion
and video take turns on one GPU with atomic eviction under a lock, including a
`_wait_for_vram_settle` because the driver reclaims killed VRAM asynchronously. ZOC's
`plan_residency` refuses; the arbiter *sequences*. Read it first.

### Gap B — Agent coding is a thin loop

ZOC: `react.py` (951) + `toolsets.py` (326) + 4 tool files.
unsloth: `studio_tool_loop.py`, `tool_loop_controller.py`, `tool_stream_exec.py`,
`tool_call_parser.py`, `tools.py`, `tool_healing.py`, `passthrough_healing.py`, `_tool_policy.py`,
`sandbox_site/`, plus three subagent implementations.

Three things ZOC has no equivalent of:

1. **Tool healing** (`tool_healing.py`, `passthrough_healing.py`) — local models emit broken tool
   calls constantly: wrong JSON, hallucinated params, prose wrapped around a call. Healing repairs
   them instead of failing the turn. This is the difference between "the agent works" and "the
   agent works with a 30B local model", which is your entire use case.
2. **Subagents** — `MissingSubsystems.tsx:152` says "No subagents in this build".
   `unsloth_cli/claude_subagent_mcp.py`, `codex_subagent_mcp.py` and `pi_subagent.ts` are three
   complete patterns, exposed over MCP so the parent needs no special-casing.
3. **A streaming tool executor** (`tool_stream_exec.py`) — tools that emit progress mid-call, so a
   60-second build does not look like a hang.

For the tool *surface* itself, `locally-uncensored/src/api/mcp/builtin-tools.ts` (1440 lines) is the
better reference: it is TypeScript, it matches ZOC's stack, and its security comments already
document the bug ZOC would otherwise reintroduce (a prompt-injected model choosing its own jail
root — see §5).

### Gap C — 17 dead controls, three of which are lies

From the audit earlier this session. The three worth fixing immediately because the capability
already exists and only the wiring is absent:

| Control | Reality |
|---|---|
| `DeveloperPage.tsx:175` devtools toggle | Needs `core:webview:allow-set-webview-devtools` in `capabilities/default.json` — the same three-file bug already fixed once for the engine commands |
| `PrivacyPage.tsx:164` "No indexer in this build" | `IndexPersistence` + `POST /v1/sessions/{id}/index/reindex` both exist |
| `InstructionsPage.tsx:215` "No memory store" | `memory/project_memory.py` exists with `ProjectMemory`, `MemoryFact` |

Genuinely absent subsystems: skills, extension registry. Subagents and the hooks runner were on this
list and are P2 items 15 and 17 — both landed, and their settings pages read from real producers now.
Everything else on the list has no producer to point at and should stay disabled with its honest
reason.

### Gap D — Installers and prebuilts are narrow

ZOC installs llama.cpp builds from GitHub releases with SHA-256 verification — good, and better
audited than either reference. But it stops there. unsloth ships
`install_llama_prebuilt.py`, `install_node_prebuilt.py`, `install_whisper_prebuilt.py`,
`install_sd_cpp_prebuilt.py`, `install_python_stack.py`, `install_manifest.py`, `prebuilt_core.py`
and `node_prebuilt_pins.json` — a pinned, manifest-driven prebuilt system.

Also missing and cheap: `install_watchdog.rs`, `preflight/`, `native_backend_lease.rs`,
`desktop_backend_owner.rs`, `process_identity.rs`. These are the modules that stop the failure you
hit live — Agent_Runtime stuck at `starting`, `port —`, "0 servers", "Reconnecting…".

---

## 3 · Phased plan

Each phase ends with something demonstrably working. No phase depends on a later one.

### P0 — Stop the bleeding (1–2 days)

Small, verified, high-confidence. Nothing here is research.

1. `--cpu-moe` + `--n-cpu-moe` in `build_server_args`, with a `moe: bool` on `LocalModel` detected
   from GGUF metadata (`expert_count > 0`). **Test on Qwen3-30B-A3B before anything else** — this
   is the flag that makes your current model usable.
2. `--cache-type-k/v` as a Hardware-page control (`f16` / `q8_0` / `q4_0`), defaulting `f16`.
3. `--jinja` on by default. Required before tool-calling can be trusted.
4. Port `gpu_arbiter.py` to Rust (129 lines) and replace the residency *refusal* with *eviction*.
5. Fix the three false-tooltip controls in Gap C.

**Exit test:** Qwen3-30B-A3B loads with experts on CPU, tokens/s recorded before and after, KV in
VRAM at q8_0, one GPU consumer at a time.

### P1 — Model running done properly (1–2 weeks)

6. Port `offload_layout.py` → a GGUF tensor-layout reader (ZOC has no GGUF metadata parser; this
   also retires the `ponytail:` heuristic in `classify_fit`, where `n_gpu_layers/99` currently
   stands in for a real block count).
7. Port `offload_cost_model.py` + `offload_planner.py` → replace `-ngl N` hybrid with `-ot`
   planning. This is the 22× item.
8. `--fit on` as the fallback when planning has no layout.
9. `--tensor-split` / `--main-gpu` from the per-card list added earlier this session.
10. Speculative decoding: `--model-draft` + `--spec-*`, draft model picker in Model Defaults.
11. Collapse the separate embeddings server into one llama-server with `--embedding`.

**Exit test:** a model larger than VRAM runs at >10× its `-ngl`-hybrid speed, with a Hardware page
that shows the actual plan (which tensors host, which device, measured t/s).

### P2 — Agent coding that survives a local model (2–3 weeks)

12. Port `tool_call_parser.py` + `tool_healing.py` + `passthrough_healing.py` into
    `apps/agent-runtime/src/tools/`. Bring their tests.
13. Port `tool_stream_exec.py` — progress during long tool calls.
14. Widen the tool surface using `builtin-tools.ts` as the model, keeping ZOC's existing path jail.
15. ~~Subagents via MCP, following `claude_subagent_mcp.py`. Turn on `MissingSubsystems.tsx:152`.~~
    **Done** — as a tool (`tools/subagent.ts`), not an MCP server: the references are servers because
    their parent is someone else's CLI, and ZOC owns its parent loop. The child gets Ask mode's
    read-only registry, 12 steps, 6 spawns per Run, and the Run's own model, instructions and abort
    signal. `AgentsPage.tsx` replaced the empty state.
16. `_tool_policy.py` → a real permission policy behind the existing Permissions page.
17. ~~Hooks runner (`MissingSubsystems.tsx:212`).~~ **Done** — `hooks/runner.ts`, called from
    `permissions/gate.ts` after both permission gates, so a hook narrows what the agent may do and
    never widens it. Configured on `HooksPage.tsx` and carried on the run request.

**Exit test:** a 30B local model completes a multi-file refactor with tool calls, no manual
intervention, malformed calls healed and logged rather than fatal.

### P3 — Shell hardening (1 week)

18. ~~`preflight/` — check engine, ports, disk, VRAM *before* declaring ready.~~ **Done** —
    `apps/desktop/src/preflight.rs`: engine resolution, loopback bind, `~/.zoc-studio` writability,
    free disk and memory, judged by a pure `evaluate` over a probed `Facts`. Logged at startup and
    re-runnable from Settings → Runtime. It does not block the supervisors: one missing binary must
    not cost the editor.
19. ~~`install_watchdog.rs` + `native_backend_lease.rs` + `desktop_backend_owner.rs` +
    `process_identity.rs` — this is the fix for Agent_Runtime stuck at `starting`.~~ **Done** —
    one module, `apps/desktop/src/backend_lease.rs`: every spawned child is recorded as
    `(pid, start_time)`, and each launch reaps the previous run's survivors before spawning. A pid whose
    start time no longer matches is dropped, never signalled. Covers all three children, including the
    `llama-server` that was holding VRAM until reboot. The watchdog half is a `read_timeout` on the two
    download clients rather than a task watching a byte counter — a transfer that connects and then
    stalls is now a pausable failure instead of a frozen progress bar.
20. ~~Manifest-driven prebuilts (`install_manifest.py`, pinned versions per platform).~~ **Done** —
    `scripts/prebuilts.json` is the only place a version is decided; `scripts/install_manifest.py`
    resolves it, builds the per-platform artifact URL and verifies the download's sha256. The installer
    and `make doctor` both render their commands from it, and `verify_language_servers.py` fails when
    either stops carrying the pinned version. `releases/latest/download` is gone.
21. ~~Rotate the remaining unbounded logs; `SidecarLog` covers the two sidecars, the gateway needs
    the same.~~ **Done** — `zocai_gateway/log_rotation.py` at the same 8 MiB ceiling, applied to
    `security.log` and the Session_Diary. The diary needed more than a cap: it is the only durable
    record of a run, so `read_diary_entries` reads across generations and a roll mid-run no longer
    truncates that run's own beginning.

**Exit test:** kill any child process at any moment; the app reports the real state and recovers
without a restart.

### P4 — Reach (ongoing)

22. ~~Skills system (`MissingSubsystems.tsx:117`).~~ **Done** — `agent/skills.ts` discovers
    `.zoc/skills/<name>/SKILL.md` through the jailed workspace tools and `~/.zoc-studio/skills/` through
    Desktop_Core's fixed `/user/skills` bridge endpoint, which takes no path; `use_skill` returns one body
    on demand. Workspace wins a name clash and the shadowed personal skill is reported rather than
    dropped. Progressive disclosure: descriptions are always in the prompt, instructions never are until
    the model asks. `SkillsPage.tsx` lists both sources, tagged, plus what was refused and why.
23. Extension registry.
24. ~~Remote access — `locally-uncensored/src-tauri/src/commands/remote.rs` is the reference, but
    **do not copy its shape**: 4,241 of its 6,185 lines are an HTML/JS app inside a Rust string
    literal that no linter, typechecker or test ever sees. Build the UI as real `.ts` and
    `include_str!` it.~~ **Done, and the transport already existed.** `apps/desktop/src/share.rs` was a
    complete read-only LAN share — opt-in, token-gated, `GET`/`HEAD` only, a two-route proxy allowlist,
    loopback upstream, with tests — and **nothing in the app called it**: `shareSession` had a bridge
    wrapper, a capability grant, a viewer-context module, and no component. So item 24 was the missing
    surface, not a missing transport: `RemotePage.tsx` (real TSX, no `include_str!` needed) starts and
    stops a share for the newest run, shows the tokened viewer link, the LAN address and the live viewer
    count, and states what a viewer *cannot* do alongside what it can. Reach is unchanged: LAN only, no
    tunnel, no relay, plain HTTP — and the page says so.

---

## 4 · Copy, port, or avoid

**Port with tests (they are pure arithmetic — the best kind to move):**
`offload_planner.py`, `offload_cost_model.py`, `offload_layout.py`, `gpu_arbiter.py`,
`tool_call_parser.py`, `tool_healing.py`, `llama_server_args.py` (as a flag table, not verbatim).

**Read for design, write fresh:** `llama_admission.py` (ZOC's `plan_residency` is a decent start),
`builtin-tools.ts` (adapt to ZOC's jail), the subagent MCP servers.

**Do not copy:**
- `remote.rs`'s embedded-JS pattern (§P4).
- locally-uncensored's CI posture: `cargo check` only, 438 Rust tests never run, lint red since
  April by policy. ZOC's CI is stricter and that is an asset.
- Its Linux secret handling: API keys fall back to reversible base64 in localStorage because the
  keychain path is Windows/macOS-only. ZOC has a real vault (`secrets.rs`, Argon2) — keep it.

---

## 5 · Security carried over

Both references made the same mistake and fixed it; ZOC must not reintroduce it when the tool
surface widens in P2.

`locally-uncensored/src/api/mcp/builtin-tools.ts:589` — a prompt-injected model set
`workingDirectory: "C:/Users/<user>/.ssh"` and enumerated any directory. The fix: the model never
supplies the jail root; only the user-chosen workspace does.

ZOC's exposure today is the same shape and currently benign: `workspace_root()` returns
`PathBuf::from(wd)` from a renderer-supplied argument with no validation. Containment *within* that
root is correct and adversarially tested — but every jail test supplies the root. **Before P2 lands
more tools, validate the root at the Rust boundary**, which is the principle ZOC's own
`engine_registry.rs` already states: the Rust side, not the JS caller, enforces the intent.

**Done, and the diagnosis was half right.** `set_workspace_root` already canonicalised and required an
existing directory. The hole was the *other three* entry points: `lib.rs`'s boot seed,
`desktop_config_get` and `legacy_import` each installed `desktop.json`'s string with a bare
`PathBuf::from`, so a stale or hand-edited config became the jail root unchecked. All three go through
`workspace::validated_config_root` now, which drops an invalid root rather than repairing it.

Added with it, because canonicalising a path says nothing about whether a project lives there:
`refuse_sensitive_root` rejects the filesystem root, `$HOME` itself, and `~/.ssh`, `~/.gnupg`, `~/.aws`,
`~/.kube`, `~/.zoc-studio`. Rooting at any of those would make the reference's bug legitimate — a model
asking for `id_rsa` would be asking for a file genuinely inside its workspace. Canonicalisation happens
first, so `~/projects/../.ssh` and a symlink to it are both caught. Deliberately a short list rather
than "no dot-directories": `~/.dotfiles` is a real repository.

---

## 6 · Sequencing note

P0 item 1 (`--cpu-moe`) is a few hours of work and is the difference between your current model
being unusable and being usable. Do it before reading any further into this plan.
