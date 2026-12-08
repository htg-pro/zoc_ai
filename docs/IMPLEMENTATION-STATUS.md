# Integrated Linux workbench implementation

Updated 6 December 2026. This records implementation progress on the approved ten
milestones against the mounted application. It supersedes the earlier architecture
analysis and comparison plan; those documents remain as historical evidence.

The source contains the integrated execution, editing, persistence, knowledge,
review, task and research paths described below. The installed product still
needs release qualification. Automated source checks cover the working tree.
Desktop, model and hardware acceptance requires fresh packages built from a tag.

## Ownership and execution

- React owns mounted editor, chat, knowledge, task, settings and review surfaces.
- TypeScript Agent Runtime owns AI execution, admission, model requests, tools,
  permissions, delegation, budgets and run lifecycle.
- Rust Desktop Core owns model supervision, secrets, native filesystem/process
  operations, worktrees, checkpoints and Linux command isolation.
- Python Workspace Services owns sessions, transcripts, durable task records,
  documents, lexical retrieval, project memory and MCP hosting.

Production Python inference endpoints are compatibility adapters to Node. Native
supervision publishes a private, atomic discovery descriptor; its generation and
launch-directory identity prevent controls from targeting another desktop run.
Unavailable or ambiguous admission cannot fall through to Python execution. Injected
Python engines remain deterministic test seams. The legacy standalone benchmark POST
reports unavailable in production and directs users to per-run inference receipts.
Existing benchmark history remains readable. Legacy diary migration copies
bounded, ordered historical records into durable sessions without admitting runs.
Explicit session identities join multiple runs; unknown grouping stays per-run.
Original generations remain unchanged. Complete raw bytes, including malformed,
rejected and torn records, are preserved in versioned content-addressed archives
before canonical import publication; accepted records also remain inspectable in
inert migration sidecars. Migration covers the two retained generations and retains
the 32 MiB aggregate source and 20,000-record limits. Missing prompts/model settings
cannot be reconstructed. Workspace-scoped compatibility readers do not execute AI.

## Milestone acceptance ledger

### 1. Baseline and capabilities

Existing workspace changes were preserved. The capability registry maps mounted
actions to executing services, handlers, permission requirements and observed
availability. Service advertisements and current selection/run blockers determine
whether actions can run. Failed or unqualified services retain an actionable
reason. Pinned frameworks and the existing design/token system are retained.

Primary implementation: `apps/frontend/src/features/capabilities/` and runtime
capability routes. Whole-surface desktop interaction remains an installed-app gate.

### 2. Canonical AI execution

Mounted chat submits to Node through `canonical-run-client.ts` and the structured
chat transport. Admission carries stable session/message/run identities,
idempotency, workspace scope, selected model, settings, budgets, permissions and
context. A retry coalesces before planning; retained successful admission identities
are not evicted in a way that repeats effects. Steering, approvals and cancellation
target the followed run, including an older task attempt in a multi-run session.
Native workspace changes restart the workspace-bound Node runtime. Python rebinds
from the persisted selection, including an explicit clear. Workspace config is
staged before replacement so readers see a complete old or new document.

Live discovery restores the original run from a matching structured snapshot and
sequence cursor. Child runs use the same manager and yield/reacquire the local
inference slot. Chat, tasks, compaction and editor AI requests share manager-owned
FIFO leases. Raw HTTP response draining is tracked separately from SDK message
completion: visible cancellation suppresses output promptly while capacity stays
occupied until transport EOF. A stalled drain reports the provider unavailable and
refuses queued requests. Cloud transport fails closed when the native consent bridge
cannot verify access. Socket transport, actual provider streaming and installed desktop
integration still require unrestricted Linux checks.

Canonical chat and commit-message generation honor provider endpoints saved in
Settings. Custom providers use OpenAI-compatible chat completions. Edited built-in
URLs use the selected provider's supported API, and provider-native search requires
the shipped endpoint. The vault scopes each custom or edited key to the configured
provider and normalized base URL. Existing keys for shipped URLs still work.
Custom and edited URLs from older settings need a key saved for that URL. The
original vault entries are preserved. The runtime refuses cloud dispatch offline,
including through loopback, and rechecks the credential and native network policy
before each request. Redirects and automatic cross-endpoint fallback are blocked.
Editor suggestions and inline edits retain their supervised-local and shipped-cloud
endpoint contract. Settings reports the native network policy verdict for the URL.

Approval prompts expose the executable, exact JSON argument boundaries, working
directory, timeout, full input fingerprint, proposal/hunk identities and known network
destination. Bounded summaries disclose truncation and direct the user to the full
tool input. Display text cannot create an allowlist or reusable grant. Server-held
grant identities bind the tool, effect, workspace, full JSON input and declared target;
changed arguments, working directories or destinations require a new approval.
Inputs are detached and deeply immutable before approval or hook waits. Partial
selections cannot grant the original full action, and provider registration honors
the actual approved scope. Main-workspace approval remains required per action.
Recorded approval decisions take precedence over provisional UI answers. Expired
canonical approvals restore as inactive receipts with an explicit expired state.
Canonical command approvals now publish their settled decision and scope under
the original request identity before the pre-effect checkpoint. Completed command
history therefore retains the actual approved call receipt after restart, rather
than an unanswered prompt. A live connection failure preserves partial work and
directs the user to inspect its saved receipts; it cannot claim nothing was sent.

### 3. Local model setup

Native admission validates GGUF metadata and shards, sums shard bytes, distinguishes
free/resident memory, and includes context/KV-cache costs, expert placement,
selected-device memory and OS headroom. Admission reprobes after eviction. Load
generation/cancellation guards prevent obsolete results publishing an endpoint.
The native loader qualifies the exact model with a bounded loopback chat request
before publishing its endpoint. Runtime admission and the mounted model selector
require per-resident verification evidence. Onboarding uses the native result.
Its older-shell probe checks the selected model ID and generated text. GPU layer
status uses the engine's reported offload count and stays unknown when positive
offload cannot be confirmed. Known placement updates the resident demand estimate.
When the incoming model fits alongside a working model, replacement leaves the
old model available until the new one passes inference. Reloading the same model
stages a private candidate on a fresh port and requires measured headroom for both
processes. Insufficient headroom asks the user to stop the old model explicitly.
Failed or cancelled same-model candidates leave the qualified instance available.
Other-model loads can still require pre-load eviction under memory pressure.
Runtime-state publication stages and syncs a fresh file. If that write fails,
the supervisor logs the error and tries to remove the stale descriptor.
The compatibility descriptor can survive a filesystem failure. Canonical chat,
tasks, editor inference and auxiliary requests qualify against the authenticated
native bridge. It reads the current pool and checks the supervised child for exit.
The runtime checks the pinned model again after queueing and before provider
dispatch. A lost bridge or changed endpoint produces an unavailable response.
Local provider dispatch rejects redirects and destinations outside the qualified
endpoint. The descriptor remains available to diagnostics and older consumers.
Existing MoE, quantized cache, Jinja, resume and supervisor logic remains in place.

CPU and AMD Vulkan must be qualified with identified imported weights, engine
commit and hardware. No real model inference or GPU performance was measured in
this sandbox. Hardware admission estimates are not benchmark results.

Provider dispatch now records individual inference receipts with actual run model
and provider identity, runtime process/clock identity, monotonic request/first-output/
completion timestamps, provider token counters and complete/failed/cancelled state.
These receipts persist in canonical usage and message metadata and can be inspected
on live or restored chat turns. Queue preparation and tool waits are outside the
provider interval. Missing counters remain unavailable; streamed characters and
chunks are never substituted for token counts. Runtime first-output latency includes
prefill and transport and is distinct from native decoding timing.

Partial provider EOF and error, content-filter, length or unknown finish reasons
fail the run while retaining output. SDK-swallowed step callback failures remain
sticky and block later dispatch and successful child results. Both managed child
execution and the exported direct fallback enforce terminal completion; canonical
composition selects the managed executor. Denied/input-invalid and preliminary
tool outputs cannot establish passing verification. Later failed checks remain
represented after the 100-receipt bound.

The local compatible provider requests final usage and raw SDK chunks. A bounded
numeric extractor retains only validated final llama-server prompt/generation
counters and durations, with matching model, response identity and provider token
count. Raw chunks do not enter transcripts. Contradictory or missing native timings
retain an explicit unavailable reason. The mounted inspector keeps runtime rates
separate from native generation speed and rejects inconsistent restored measurements.
Native launch sets the selected model ID as the single llama-server API alias,
uses the selected local weights in offline mode, and strips inherited engine
argument overrides. Invalid, split or trimmed aliases are refused before changing
model residency. The managed engine binds loopback only. Malformed raw output
after a provider finish cannot publish a completed timing receipt.

### 4. Durable sessions and recovery

Sessions contain multiple structured runs and support rename, pin, archive,
restore, search and export. Drafts are stored per session. Atomic revision-aware
operations replace whole-session overwrite behavior; operation identities make
retries safe. Legacy records are retained with versioned backups. Conflicts,
corruption and save failures are explicit.

Invalid UTF-8, non-finite JSON, malformed drafts/records and missing transcript
primaries with backup history now use the same complete-backup recovery path.
Read and write recovery choose the same revision; unreadable originals are retained
and strict writes refuse them. A missing task-board primary with an existing backup
fails closed instead of exposing an empty board. Backup copies stage, synchronize
and rename; interrupted copies preserve the previous backup. Cleanup errors after
a committed transcript save are reported without claiming that commit was lost.

Session selection reads the target before replacing current turns and local input.
Unreadable targets expose a persistent restoration alert and explicit retry; sending
and draft saving remain paused while local input stays editable. Backup notices name
the actual selected predecessor and remain visible after local edits. Runtime
discovery, draft saves and retries retain their selection/stream generations.

The mounted session loader lists existing sessions while a background gateway
worker imports legacy diary history. Same-workspace requests share that import and
the application discards its report after a workspace switch. The sidebar reconciles
committed imports while preserving concurrent metadata edits. Create-only publication
and stable migration identities support retry after interruption;
source changes or identity conflicts refuse replacement. Explicit historical prompts,
partial assistant output and terminal status are preserved without constructing
replayable tools, approvals, file proposals or a resumable run journal. Import failures
remain visible while already persisted canonical sessions remain listable.

Raw generation blobs and their source/hash manifests are stored under
`.zocai/legacy-diary-backups.v1`. No-follow directory descriptors anchor archive
creation, verification and cleanup. File and directory synchronization precede the
create-only manifest commit; existing archives are verified rather than replaced.
Source and archive identities are rechecked immediately before session publication,
and replaced staging entries are preserved during error cleanup. Previously imported
parsed-only receipts remain valid and gain raw backups on retry. Read-only modes
and application checks do not prevent another process owned by the same user from
changing storage; detected changes refuse publication and retain the original data.

Runtime snapshots preserve partial messages, structured parts, context and tool
receipts. Periodic checkpoints and pre-effect flushes stop further execution when
persistence fails. Interrupted work is inspected/resumed explicitly; recovery does
not blindly execute completed commands or mutations again. Model dispatch and each
finished tool step await durable checkpoints; a failed save remains sticky and
blocks further effects. Hooks use the same pre-command checkpoint boundary. Real crash, full-disk
and upgrade preservation remain installed-app qualification gates.

Restoration binds both provider and model identity, including sessions where multiple
providers offer the same model ID. Missing identities do not select a different
provider. The initial composer creates and stores a session draft before the first
run; pending creation, clear-to-empty edits, attachment selection, send completion
and external command adoption retain their workspace/session generation. Switching
to an extension transcript awaits draft persistence and preserves a pending reply.

### 5. Editable coding IDE

Mounted Monaco uses buffers, tabs, undo/redo, dirty indicators, atomic hash-guarded
saves, recovery and external-change detection. Exact line/column/selection is
carried through navigation. Selected unsaved code is hashed and labelled in the
run context. Native editor opens reject special files and symlink replacements.
Saves recheck content, parent identity and write permissions after staging, and
preserve file mode. Filename lookup walks paths without reading file contents. Content
search carries exact UTF-16 navigation columns alongside byte offsets. Replacement
previews bind the constrained result set, hashes, byte ranges and selected matches;
changed or truncated previews cannot apply. Applied replacements return filesystem
checkpoint receipts and preserve CRLF, Unicode and literal replacement text.

Mounted shortcuts, the palette, Monaco actions and worker contributions share an
execution registry with owner cleanup and current availability checks. Persisted
editor chords reach Monaco; extensions cannot replace built-in commands. Extension
editor writes preserve undo history and honor read-only/recovery state. Host notices
have a mounted, dismissible region. Missing language providers report their reason.

Terminal failures expose retry/restart instead of mock output. Task discovery binds
workspace identity, supports process arguments and constrained workspace variables,
and rejects unsupported shell/background/environment forms. Task availability and
dispatch both check workspace-specific trust; canonical command receipts reach a
bounded read-only output pane. Python PTY output retains a bounded tail and
observable truncation, with exit receipts preserved for late readers.

TypeScript/JavaScript, Python and Rust language services are available when their
qualified local servers are installed; missing servers report unavailable. Monaco,
LSP, PTY and real repository editing still require desktop integration tests.
The mounted Problems checker uses local project tools, honors workspace trust
and preserves existing findings when tool setup fails. Ruff diagnostics
include file, line and column and cannot apply project-configured fixes.
The editor reports language service readiness after initialization and discards
diagnostics from a closed connection. Native desktop IPC starts fixed system
executables for TypeScript/JavaScript, Python and Rust. It checks the active,
explicitly trusted workspace, pins that directory through bubblewrap's read-only
descriptor mount, and uses a private home and temporary directory with networking
disabled. Missing binaries or mount support report unavailable. Workspace changes
or trust revocation close native connections. The former Python WebSocket route
refuses launches. Native namespace enforcement, WebKit initialization and real
language servers remain installed Linux qualification gates.

### 6. Local knowledge

Workspace code, Markdown, text, CSV and text-based PDF sources retain identity,
content hashes, extraction/index status and passage/page ranges. PDF extraction
uses bounded trusted Poppler execution and reports unavailable when Poppler is
missing. Lexical retrieval is available offline; optional embedding services must
advertise their real readiness separately.

Mounted collections, notes and editable/deletable project memory use durable
operations. Memory updates require approval. Runtime retrieval checks workspace,
source revisions/hashes and citation passages. The context inspector shows actual
live or restored sources, selected code, exact ranges, token estimates and
truncation. Disk selections with columns resolve exact UTF-16 ranges and preserve
line endings. The Context tab lets users review and attach bounded excerpts from
workspace diagnostics and the active terminal. The run validates the excerpt hash,
workspace and selected provider/model. Reviewed excerpts use that destination
without fallback or auxiliary summarization, and the transcript retains their
exact text, ranges and truncation. Retrieved passages are untrusted data and
cannot grant permissions.

Lexical matching searches the complete extracted chunk before choosing a bounded
original-text excerpt, so long source/CSV lines remain searchable. Citation line
ranges cover the actual excerpt. New PDF citations keep each hit within a Poppler
page, with page-relative extracted lines in results, model context and saved
receipts. Older unpaged extracts remain searchable. The optional document
reranker uses the offline lexical index to select up to 32 cited passages,
then reorders them with locally cached FastEmbed weights. It is enabled through
`ZOC_STUDIO_KNOWLEDGE_EMBEDDINGS=1` when the optional dependency and cache have
already been provisioned. Late, busy or failed reranking returns keyword results,
and search records which ranking actually ran. Standard packages omit the optional
runtime and document embeddings await live qualification. Reopened registries validate file signatures and
approved-memory references; corrupt tracking cannot disable changed/deleted source
invalidation or turn a file snapshot into an editable note. Missing primaries with
backup history fail closed, and backups stage/fsync/rename. Nonblocking regular-file
opens refuse FIFO replacement. PDF extraction rejects invalid UTF-8 and binary text
with an actionable error and cleans bounded extractor output after failures.

### 7. Review, Git and Linux isolation

Structured proposals apply selected hunks at the native boundary using proposal
identity, expected hashes, approved selections and transactional receipts. Managed
worktree review binds both main and isolated bytes; it checkpoints before applying
selected text hunks and leaves staging/commits to explicit Git actions. Stale main
or isolated edits, dirty affected buffers and invalid selections are refused.
Legacy broad worktree diff/staging and merge commands are removed from production
handlers and ACLs; compatibility calls return review-required errors.

Initially qualified review shapes are UTF-8 regular-file create/modify/delete.
Binary/invalid UTF-8, symlinks/submodules, mode changes, renames, oversized files and
main edits outside the proposed hunks report unavailable. After a partial apply,
a fresh preview can offer the remaining hunks when exact original hunks reconstruct
the current main file byte for byte. Files with all their content already present
drop out of fresh reviews after rename detection. Every round uses its own proposal
identity and rollback checkpoint. Native checkpoints provide inspectable,
hash-guarded rollback of original bytes. Capture
publishes a complete fsynced directory or refuses the mutation; failed/interrupted
captures cannot hide existing checkpoints. Capture and restore share the 20 MB
per-file limit, with bounded file count and total capture bytes. Restore binds the
manifest and every staged blob, including legacy blobs, to the approved preview and
rechecks after temporary-file staging. Restore also binds the preview to the current
workspace directory identity on Unix. Worktree review, native hunk application
and search replacement verify the approved source bytes before publishing
their checkpoints. Linux checkpoint and replacement snapshots read through
no-follow directory descriptors. Search replacement rechecks the constrained
result set after staging and excludes transaction temporary files from discovery.

The review panel keeps the last apply receipt visible while refreshing the
remaining hunks. Each round requires a fresh selection and confirmation. Loading
and failed refreshes clear stale selections. Dirty buffers, unresolved disk
conflicts and affected crash drafts block application.

Linux transaction staging, replacement, deletion and cleanup use pinned directory
descriptors opened without following ancestor symlinks. Regular-file preimages,
outputs and operation counts are bounded. Exclusive, fsynced staging is checked
against target bytes, inode/mode identity and the approved proposal before mutation.
Rollback touches only applied entries and reports a conflict rather than replacing
external edits. Native text apply also refuses invalid UTF-8, freezes path aliases,
materializes ordered edits once per final path and reserves the provenance ledger.
Unified patches preserve CRLF and explicit EOF newline changes, validate declared
ranges and reject overlapping hunks.

Linux uses anonymous, fsynced files for prepared edits on filesystems that
support them. A create links its staged file directly at the destination and
refuses an existing path. A replacement briefly links a temporary sibling,
rechecks the target, then renames the staged file over it. Filesystems without
anonymous staging use exclusive named files. Individual replacements are
atomic. An interruption in a multi-file batch can leave earlier edits applied
and can leave a temporary file during the link/rename interval or with named
staging. A Linux test exits a child after its first durable file commit and
confirms that anonymous staging leaves no pending temporary filenames at that
boundary. A fresh checkpoint preview restores the original bytes and detects
later external edits before restore. Installed crash recovery and unrestricted
concurrent-write tests remain release gates.

The mounted Git panel supports selected staging/unstaging, checkpointed discard,
staged-only commits, reviewed branch creation/switching and inspected regular-file
merge resolution. Merge abort retains recovery checkpoints; other in-progress Git
operations and unsupported conflict shapes report external-client requirements.
Git subprocesses have deadlines and output bounds; partial captures cannot produce
snapshot tokens. Legacy renderer patch/transaction and automatic whole-workspace
commit routes are revoked. Applying runtime proposals leaves unrelated files unstaged.
The Git panel creates same-repository GitHub pull requests from already published
branches. It previews the destination and exact payload, then requires confirmation.
Native confirmation consumes a workspace-scoped review ID, checks the current
online setting, and uses the dedicated vault credential for one request.
Installed GitHub publication and the native Git fixture workflows await qualification.

Automatic Git worktree operations use a guarded Git runner with a cleared
environment, external helpers, hooks and network transports disabled, and the linked
worktree's private Git directory and index verified before checkout. Files using
external filters are checked out as committed bytes, including Git LFS pointers.
The source regressions exercise Linux x86-64. Linux ARM64 support is unqualified.

Review visibility probes the selected run's native checkout rather than the composer's
future isolation preference. A successful availability probe only enables the control;
the explicit review action fetches a fresh proposal. Late and foreign probe results
cannot make another run reviewable.

Linux commands use a bubblewrap adapter with private home/tmp, confined writes,
sanitized environment, explicit toolchain mounts and network denied by default.
Required isolation cannot silently fall back to unsandboxed autonomous commands.
The actual namespace enforcement test runs only on unrestricted Linux CI.

### 8. Bounded tasks

The mounted Activity task board stores plans, schedules, attempts, checkpoints,
usage and actual verification evidence. Explicit start, checkpoint review, coding
continuation, pause, cancellation,
approval waits and review completion use revision-aware runtime actions. Writing
tasks require separate worktrees. One local inference slot is the default; jobs and
children share FIFO admission, ownership and cancellation.

Steps, time, tokens and iterations are bounded. Writing tasks can opt into cgroup v2
CPU, memory and process/thread limits for their sandboxed command trees. The runtime
serializes limited commands within a task. 100% CPU represents one logical core.
Memory and process-limit hits fail the command receipt and pause or exhaust the
durable attempt. The resident model is shared and follows the separate inference
budgets. `ZOC_TASK_CGROUP_ROOT` selects a dedicated delegation owned by the desktop
user, with `cpu`, `memory`, `pids` and `cgroup.kill` available. The desktop runs in
a child cgroup of that delegation. Opted-in tasks cannot start when required
support is unavailable. Kernel enforcement and cleanup await the delegated Linux
CI test.

The task meter reserves input and output together before each provider dispatch.
The primary run, retries and managed children share both the token allowance
and the step ceiling. Local tasks send the exact rendered chat body, including
tool definitions, to the bundled llama.cpp token-count endpoint before
generation. A missing or invalid count blocks generation with an actionable
error. The provider receives a completion cap based on the remaining budget,
including tokens reserved by concurrent calls. Cloud tasks estimate input at
dispatch and reconcile against reported usage. Provider-reported overruns fail
the attempt. Missing final counts consume the attempt's reserved amount and
stop further inference in that attempt. Tasks skip the separate automatic
summarization call. The production tokenizer path still needs live CPU and AMD
Vulkan qualification. A durably settled attempt that spent the available budget
without producing an eligible result publishes an exhausted checkpoint. A
qualifying result from the last step can still be accepted after review. Completion
eligibility comes from the runtime. Writing results require recorded passing test
receipts; read results require actual captured evidence, declaration and explicit
review. Failed required checks cannot be accepted as success. The UI displays the
runtime's reason and the recorded evidence.

After an interruption the board exposes three actions. **Open transcript** opens
the saved evidence without a model. **Review checkpoint** inspects the retained
worktree with read-only tools. **Continue coding** admits a fresh writing run
against the same worktree and the remaining task budget. The runtime binds this
decision to the current board revision and checkpoint hash. Unresolved effects
require acknowledgement of that checkpoint. New commands and changes require
fresh permissions.

Each writing segment records its owner, predecessor, checkpoint writer, transcript
position and tool receipt hashes. The desktop checks both Git registration links,
branch, commit, common repository and native directory identity before binding a
fresh run. Handoffs wait for earlier effects to drain. The runtime persists worktree preparation
before opening the model. A failed preparation can retry its inherited
checkpoint. After a crash, a segment that may have used inference consumes its
reserved budget. A record proving preparation never finished preserves its
observed usage. Continuing uses the same logical iteration and the 16-attempt
limit still applies.

After a desktop restart, a uniquely qualified local model can be resolved on its
new port. The runtime pins that endpoint for the new attempt. Older task
configurations identify the model by provider and model ID. They lack an original
weights digest. A failed test requires a rerun of the same executable, argument
list and working directory. Interrupted attempts reconcile verification against
hash-bound parts of the original transcript, and explicit result acceptance
rechecks that evidence. Missing or ambiguous settlement evidence blocks acceptance.

Writing tasks can opt into separate planner, researcher, implementer and reviewer
runs. Each role has its own run ID and transcript under the task, and enters the
same inference queue. Completed stages settle their transcripts and budget usage
before the runtime admits the next role. Research needs a declared result with
evidence. The implementer uses a separate worktree and records the actual tests.
The reviewer reads that retained worktree and its saved test receipts. Stage
handoffs carry evidence and cannot authorize tools. A stopped or interrupted
stage needs explicit resume, and unsuccessful verification prevents acceptance.
Existing task definitions retain their execution mode. Real-model staged repair
on installed system fixtures remains unqualified.

### 9. Research and ecosystem

The separate `browser_research` MCP worker uses a fixed Chromium CDP-pipe adapter.
Its initial supported scope is static unauthenticated public HTTPS documents, with
public-address checks, DNS-pinned access and same-origin redirects. It excludes
cookies, authentication, scripts and subresources. Every access requires exact
domain/URL permission; trusted grants do not enter ordinary child environments.
Source URLs/excerpts are retained as evidence; website text cannot widen policy.

Skills, hooks and configured MCP integrations reach the canonical runtime. The
parent transcript receives typed hook and managed-child progress through the
same sequence and checkpoint path as other run parts. Each hook invocation
reports its tool, phase and outcome. Child rows carry the actual managed run ID
and settle after the child's transcript save. A stopped parent with an unsettled
activity shows an unavailable outcome. Hook activity rows omit arguments and
process output. Hook cancellation reaches the native command adapter.

Saved bugfix/refactor/documentation/testing/research presets create durable tasks. Local
schedules discover due work from persisted boards in the open workspace, including
after restart before a task board has been viewed. Archived sessions are omitted.
Pre-admission failures and schedules due while the workspace runtime was unavailable
remain visible and require an explicit start. Automatic schedules use local models.
Chromium execution and online research are
unqualified here. Extension availability remains service-owned, not inferred from
an installed label.

Extension workers currently support mounted commands, editor access, namespaced
storage and visible messages. Their command API accepts an executable and exact
argv, admitting a model-free run through the same manager, structured transport,
permission broker and durable transcript. It requires a separate worktree,
qualified native isolation and exact call-scope approval, including when ordinary
workspace allowlists would allow a command. Shell strings cannot reach the legacy
PTY. Nonzero exits and timeouts remain failed results; disabling, removing or
reloading a worker cancels its owned requests. The mounted transcript exposes
approval, cancellation and receipts. Actual installed execution remains unqualified.
An uncertain admission response cancels by the exact invocation identity, including
when no run ID was received. Detached completion monitoring reads durable history
without opening a second event stream. Independent operation/deadline bounds prevent
hung history or cancellation requests from retaining a worker forever. Extension
editor reads and writes honor current workspace trust and the editor's save/recovery
state; selected subdirectory workspaces cannot widen to a whole repository worktree.

Settings provides a bounded local archive/manifest preview and explicit install
action, disable/enable and removal. Archives use the existing checked extractor.
Invalid and partially valid manifests cannot activate a subset or replace saved
records. Failed preference writes expose retry; unreadable records remain unchanged
and inactive. Observed cross-window changes require explicit reload, which advances
worker generation. The synchronous browser store has no interprocess compare-and-swap
guarantee. Marketplace download controls report unavailable until a qualified
consent-gated downloader exists. Broader authenticated and dynamic research
remain unqualified.
Contribution declarations validate every supported point and reject unsupported,
malformed or duplicate identities before activation. Live command identities have a
single owner, so one extension's palette entry cannot dispatch another worker.

### 10. Build and release gates

The Linux release workflow tests the selected VERSION-matching tag, stages fresh
frontend and sidecar binaries, and produces `.deb`, `.rpm` and portable artifacts.
Checksums, exact dependency locks, source/engine identity and executable hashes are
recorded. Bounded archive verification checks package bytes against that evidence.
Provenance is consistency evidence; it is not a release signature.

Tauri stamps the desktop executable with its package format in the Debian and
RPM archives. The manifest derives each exact native hash from the linked
executable. The archive verifier recomputes those hashes from the portable
payload and checks every native byte against the corresponding format. Clean
install, upgrade, and signed-feed tooling use the same format-specific identity.
The derivation also matched both cached native archives and their linked desktop.
Source evidence is under `dist/ci-evidence/20261205-workbench/native-desktop-hashes/`.

Installed smoke preflight verifies executable bytes. A separate launch check tests
sidecar startup under private state without a development toolchain. Desktop Xvfb startup is a
process-liveness smoke check. It does not qualify onboarding, editing, chat,
citations, tasks or restart preservation. The workflow produces inspectable
artifacts and does not publish them. Updates remain disabled until signed-feed,
interrupted-update and data-preservation tests pass. Windows/macOS qualification
follows the integrated Linux release.

The native updater authenticates a signed feed response before offering
updates or reporting that the installed version is current. It binds the
selected installer to the OS, architecture, bundle format, CPU or Vulkan
build, installed version, and signed package digest and size. Downloads refuse redirects and require
both the signed byte identity and the package signature before OS handoff.
Native commands serialize checks and installs so a pending update cannot be
dispatched twice. An install binds to the release check displayed in Settings.
It records verified download and installer start in a versioned journal before
one PolicyKit-mediated package-manager invocation. Journal writes sync the
record and containing directory. Separate app processes share the installer
lock. Restart recovery distinguishes an interrupted download, an uncertain
installer outcome, an installer success waiting for relaunch, and a confirmed
match to the running version, bundle, and backend. An uncertain outcome requires the
user to check the system package manager and explicitly acknowledge the
attempt before checking for updates again.

General Settings reports storage used by complete and partial model
downloads. Its Manage models action opens Model Defaults. This replaces a
cache-clearing control that could delete downloaded model weights.

Tests use disposable Tauri signing fixtures, abrupt test-process exits on each
side of the handoff marker, journal write failures, and mounted Settings with
simulated native responses. Source evidence is under
`dist/ci-evidence/20261205-workbench/signed-update-feed/` and
`dist/ci-evidence/20261205-workbench/update-recovery/`. The hosted feed,
official key, PolicyKit authentication, interrupted updates and rollback
through the installed app still need release qualification. The production
update gate remains disabled.

The offline signed-feed builder checks a pinned tagged manifest, exact native
archive bytes and all shipped executables before using the Tauri signer. It
prepares a local response for one installed version, bundle and backend. The
desktop rejects older signed releases and distinguishes builds with different
SemVer build metadata. Release CI checks the generated responses against the
desktop verifier with disposable keys and native Debian and RPM fixtures.
Source evidence is under `dist/ci-evidence/20261205-workbench/update-feed-builder/`.
The dedicated update qualification build uses the packaged desktop command,
transport and OS installer. It embeds a separate app identifier, HTTPS origin
and disposable signing key. Its build output and provenance use a separate
path, and production package verification rejects its profile. Mounted trials
still need two tagged qualification builds and a hosted feed. Source checks
verify the compiled Tauri context and the disposable RPM feeds. Evidence is
under `dist/ci-evidence/20261205-workbench/signed-update-qualification-build/`.

Native update journals retain the verified archive and provenance hashes.
Existing journal records remain recoverable. The mounted signed-update observer
binds the prior installation, confirmed candidate, rollback and fault trials to
the pinned package and running executable. Rollback checks include state added
during the candidate run. Both handoff interruption points must match their
durable journal phases. Denied elevation requires the PolicyKit cancellation
phase and a blocked update check. The signature trial checks the mounted error,
absence of an install action, and unchanged package and seeded files. The paired
verifier requires distinct attempt IDs for journaled faults. It keeps unearned
release gates pending. The hosted feed and real mounted Debian/RPM trials remain
external checks. Source evidence for the preceding installation and rollback
checks is under `dist/ci-evidence/20261206-workbench/signed-update-mounted-evidence/`.

The tagged workflow has independent CPU and Vulkan jobs and artifacts. The Vulkan
lane verifies its Debian and RPM loader dependencies against package metadata.
Six downstream smoke jobs cover both backends and all three formats on fresh
runtime-only images. They verify package provenance, installed bytes, runtime
dependencies and non-root desktop/sidecar startup over loopback. Their receipts
retain image and package identities, output and measured process liveness. This
workflow still needs its first tagged run.
The installed suite requires actual AMD offload on the Vulkan lane and zero GPU
layers on the CPU lane. The paired gate verifies both finalized reports against
their own manifests and one source tag. It also identifies the successful GitHub
release workflow attempt and verifies all six clean installation reports against
the two manifests uploaded by that build. The hosted check runs before either
hardware job is scheduled. Each runner matches the verified manifest digest
before launch. The paired gate independently rechecks its installed reports and
the retained preflight artifacts. Packaging runs schema checks in the locked
Python environment and applies the bundle budget to its own frontend build.
Tagged builds and installed checks for both backends remain to be run.
The 1 December source validation passed 318 release, qualification and evidence
tests, the schema drift check, and a fresh frontend build with a 618,062-byte
entry against the 620,000-byte budget. The checks and source identity receipt
are retained under `dist/ci-evidence/20261201-workbench/release-handoff/`.
Source validation for the hosted package preflight and runner manifest binding is
retained under `dist/ci-evidence/20261202-workbench/release-preflight/`.

The separate installed acceptance candidate is documented in
`scripts/fixtures/DESKTOP_QUALIFICATION.md`. It pins installed binaries, a supplied
GGUF, WebKitWebDriver and host tools, records workflow evidence, and rejects missing
receipts, wrong file effects, budget violations and cleanup failures. Research
requires both fixture consent and a separate execution flag after offline checks
pass. Its workflows and WebKit/GTK handshake are authored but unexecuted here.
The candidate now includes six real TypeScript/Python/Rust Git repositories for
bug fixes and multi-file refactors. A stale-proposal workflow also introduces an
external editor change after a real proposal, then checks the native failed apply
receipt and all fixture bytes. Main-workspace approval tests explicitly select
supervised operation through the mounted worktree control. Fixture snapshots read
bounded UTF-8 regular files through pinned no-follow descriptors; symlinks, FIFOs,
oversized data and invalid UTF-8 refuse evidence capture. Protected
behavioral tests and their verifier are provisioned separately by the trusted runner
administrator under content-addressed `/usr/lib/zoc-qualification`; preflight blocks
missing, changed or ordinarily writable bundles. Agent worktrees receive source and
frozen configuration, without reference repairs or editable tests. Exact command
arguments, compiler bytes, assertion counts, runtime receipts, permitted file effects
and recovery-checkpoint receipts must agree before a workflow can pass.

Compiler/test children require Linux x86_64 Landlock ABI 3+ and restrict file content
writes, creation, deletion and truncation to private build/home storage. Missing
confinement fails closed. Landlock does not restrict chmod or establish network
isolation; native read-only system mounts, the network namespace and independent
hash/effect checks remain separate controls. Local compiler checks demonstrate that
all six baselines fail and the held reference repairs pass 55 protected assertions;
they do not demonstrate that a model can repair those repositories through the
installed UI. RPM/portable installation and upgrade, real measured model/hardware
performance and signed updates remain separate qualification gates.

The installed desktop v2 candidate submits a fresh model request through mounted
chat, binds its run/session/workspace to the authenticated canonical inference
receipt and identifies the installed runtime and resident engine by process start
ticks and executable hashes. A passive Linux sampler records bounded raw RSS and
AMD memory observations around that provider request. The gate requires native
llama decoding counters/durations, independently pinned hardware/model/engine
identities, complete sampling coverage and the supplied latency/speed/memory budgets.
The two-second cancellation target cannot be relaxed by a fixture budget. CPU
qualification requires zero native GPU layers and reports VRAM as not applicable.

RSS covers the identified Xvfb/WebDriver and application/sidecar process trees;
shared pages may count more than once. AMD VRAM is device-global and includes other
processes. Sampled peaks are not exact physical peaks. The sampler does not launch
processes, perform inference, signal a model or access the network. Synthetic proc/
sysfs and stream tests qualify collector consistency, not real hardware performance.

`scripts/upgrade_qualification.py` adds a separate versioned file-preservation
candidate, documented in `scripts/fixtures/UPGRADE_QUALIFICATION.md`. It pins prior
and candidate tagged manifests, verifies all five installed executable hashes and
a newer binary/version transition, and compares seeded settings, models, knowledge,
sessions, drafts, tasks, checkpoints and secret-store files without publishing their
contents. Bounded no-follow reads retain hashes, permissions and ownership; evidence
is published create-only and existing writable or changed reports are refused.
The version 2 contract captures the exact package archives for both phases. DEB
and RPM capture check the installed package database and require ownership of all
five binaries. Portable capture checks the archive payload and the separate
versioned installation directories. Version 1 reports remain verifiable. The
runner owns package installation, mounted recovery, OS secret-service checks and
interrupted-install qualification. The preservation report keeps the
installed-upgrade qualification flag false. The version 2 source checks are
retained under `dist/ci-evidence/20261202-workbench/package-upgrade/`.

`scripts/upgrade_mounted_reopen.py` adds the installed mounted-state check to that
package transition. It revalidates the stopped state for each phase, identifies
the installed app process, and checks the native workspace, saved conversation
and inference receipt, draft, theme, registered model, indexed document, and task
checkpoint through the mounted app. Its verifier compares the retained
structured history across releases and binds both observations to their exact
package captures. It still requires an isolated runner with two real tagged
installs. The source checks are retained under
`dist/ci-evidence/20261202-workbench/mounted-upgrade/`.
The mounted version 2 fixture also checks credential reopening in fresh private
Secret Services. A native exporter creates a synthetic keyring and an encrypted
vault in the production format. Each packaged app must see both credentials
through native IPC. The observer binds the original keyring value digest and
unchanged vault ciphertext to the two installed captures and rejects reused bus
identities. The private service helper passed a direct test against two real
GNOME Keyring sessions. Validation receipts are under
`dist/ci-evidence/20261202-workbench/installed-credential-harness/`. The
packaged observations still need to run.

The clean Linux portable install path verifies the archive against its
provenance, extracts into a private staging directory, and publishes the
version directory by rename. A retry clears the interrupted staging directory
under the installation lock. Both portable release jobs now kill their own
installer after the desktop executable is staged, check that the candidate
was unpublished, and retry with the same archive before the offline smoke.
Clean-install evidence records the archive and staged executable
hashes. The paired gate requires both portable reports to match their selected
release manifests. Local tests exercised the actual interruption and retry
path with synthetic archives, including preservation of a separate prior
executable. Source evidence is under
`dist/ci-evidence/20261202-workbench/portable-ci-interruption/`. The two tagged
portable lanes still need their first hosted run.

The RPM lanes now interrupt a live librpm callback after the package writes
its temporary desktop file. The harness confirms the package is uncommitted,
removes only temporary files associated with that verified payload and
transaction ID, and waits for a fresh ID before retrying through DNF. It then
checks every installed executable's RPM owner, size and hash. The
clean-install reports bind this recovery to the archive and installed package.
A real RPM fixture passed in a private root with a rootless user namespace and
no network, using the system RPM transaction tools for the retry. Evidence is
retained under `dist/ci-evidence/20261202-workbench/rpm-ci-interruption/`.
The Fedora/DNF lanes still need tagged release runs.

The Debian lanes now hold the verified package's decoded payload after the
desktop executable reaches the native staging file, then kill the owned
`dpkg` process group. The harness requires the candidate to be half-installed
and the staged executable to match provenance. It explicitly reinstalls the
same archive through APT and verifies the installed package version, ownership,
executable hashes, and removal of executable staging files. A fixture using a
synthetic package passed with real dpkg and APT in an offline Debian 13
container. Version 4 clean-install reports bind recovery to the selected
archive and executable on all six release lanes. Evidence is retained under
`dist/ci-evidence/20261204-workbench/deb-ci-interruption/`. Tagged release
runs still require isolated release runners.

`scripts/upgrade_interrupted_recovery.py` now runs the recovery between a
pinned prior and candidate release and compares the seeded files across the
transition. Debian retains the prior version while half-installed. RPM retains
the prior package registration during the interrupted payload transaction.
Portable recovery also rechecks the prior executable bytes. The mounted verifier
accepts an interruption receipt only when it matches the same archives and state
captures. It qualifies the selected installed upgrade when both credential and
interruption checks pass. Source tests exercised two synthetic package versions
with real APT, RPM and portable recovery. The mounted checks used controlled
fixtures. Evidence is under
`dist/ci-evidence/20261204-workbench/interrupted-upgrade/`. Two actual tagged
packages and the mounted runner are still required for installed qualification.

The native credential store reopens an older encrypted vault even when the system
keychain now passes its startup probe. An absent or invalid vault master leaves
the encrypted bytes in place and reports that credential removal is incomplete.
Concurrent fallback writes and clears are serialized within the desktop process.
Provider settings waits for native credential operations and keeps failed saves or
removals available for retry. Source regressions exercise temporary encrypted
files, substitute keychains and the mounted React settings page. The vault accepts
only a full hexadecimal master key and decodes directly into a zeroizing buffer.
The Linux CI source gate runs the production credential store in separate
processes against a private GNOME Keyring and D-Bus service. The direct local run
passed with GNOME Keyring 51.1 and D-Bus 1.16.4 using a private filesystem socket. It
reopened a synthetic credential and encrypted vault across service restarts,
confirmed the encrypted file was byte-identical, and verified that both removals
survived another restart. The local evidence recorder's sandbox denied the same
fixture's socket bind. Its source receipts separately record 26 passing credential
regressions, clean formatting and strict Clippy, and 252 passing Python release
and upgrade contract tests under `dist/ci-evidence/20261202-workbench/native-secret-service/`.
The direct Rust workspace suite passed 655 tests with eight ignored. Credential
reopening through both tagged packages remains an installed upgrade gate.

Provider settings publishes catalogue changes only after its storage write succeeds.
The app keeps unreadable catalogue bytes for recovery. A new provider with a key
gets a durable draft containing the provider metadata before the app calls the
credential store. Reopening settings can resume that save under the same identity.
Discarding the draft clears its own key after checking the persisted catalogue for
a completed save. The draft stores no API key. The form shows the native network
policy verdict for the tested URL. Canonical cloud runs use the configured
endpoint and a credential bound to that endpoint.

The `installed-linux-desktop-v4` suite includes transcript corruption
with and without readable backups, using real UI-created sessions and known saved
drafts. It compares recovered messages, journal/checkpoints and receipts with the
actual predecessor, rechecks backup/original byte hashes after restart/retry, and
requires a new mounted retry attempt. It does not claim the latest lost revision
was recovered. Its model-crash candidate identifies a pinned engine process and
model arguments before signalling through a Linux pidfd, verifies a failed partial
inference with a cleared endpoint, and requires restart preservation of failed
lifecycle/error parts and their mounted reason plus explicit reload and a fresh
offline answer. Synthetic guards reject PID reuse, wrong mapped
executables and false completion/recovery evidence; they never qualify installation.
These candidates, stale edits and performance collectors still require unrestricted
Linux execution. The v5 completed-effect candidate now checks an exact approved
command and checkpoint before killing the owned runtime, requires the engine to
stay resident during supervision, and checks saved/mounted receipts plus a file
counter across runtime restart, desktop restart and a fresh offline run. The
installation and recovery checks still require a tagged Linux runner.

The current suite, `installed-linux-desktop-v12`, requires native inference
readiness, staged software repairs and coding continuation after an in-flight
mutation. The continuation case captures a pending approval, then waits for the
approved command's first durable write. It verifies the command's executable
bytes, argv and worktree against the pinned fixture and observes process exit
within two seconds of the runtime disconnect, before desktop shutdown. The
partial write must survive in the same worktree. The restored board requires
checkpoint acknowledgement, fresh call-scoped approvals and an exact test
invocation receipt before explicit result review. The public gate requires a
finalized passing report. The one-step budget case links
one actual local inference request to an exact fixture read, measured usage and
the typed step-budget stop. It checks that the checkpoint persists after desktop
restart with one admission and no work or acceptance action.
The full-storage case confines one stopped fixture session to a private 16 MiB
tmpfs. It requires a kernel `ENOSPC` observation, unchanged primary and backup
hashes during failure, a visible save error and a single explicit retry. After
restart it checks the saved draft, earlier structured messages, receipts,
journal and checkpoints against the observed retry.
The restarted desktop and the separate research phase verify the owned engine
before reusing a ready descriptor. If needed, the harness loads the fixture model
through its mounted control.
All six software fixtures now select staged execution. Their evidence joins
mounted stage IDs, saved task and transcript records, ordered local inference
receipts, protected test approval, retained worktree identity and the reviewer
checkpoint. The verifier checks original research reads and repaired review
reads against fixture bytes, then checks independently verified main application.
The Vulkan gate compares the native offload count with the engine log. These
scenarios await installed execution.

Application and release CI now retain bounded, sanitized command logs with atomic
pending/final receipts, actual exit status, exact argv hashes and pre/post source
identity including dirty files and submodules. Source changes or unavailable
identity invalidate a zero-exit check. Each job uploads its diagnostics even on
failure with 30-day retention; fresh-installer, clean-tag and installed gates remain
required. The recorder never marks source checks as installed qualification.

## Shared contracts and validation

### Integration repairs on 30 November

The mounted shortcut dispatcher respects consumed events, IME composition and
dialog ownership. Closing a settings or editor dialog cannot cancel a background
run, and dialog controls cannot apply an underlying review verdict. Global and
popup commands retain their declared scopes.

Successful runtime completion now waits for the final durable transcript commit.
A failed final save publishes an explicit `transcript_save_failed` error and failed
lifecycle while retaining the live partial response and tool receipts. The private
completion candidate does not advertise a replay cursor before commit. SDK
transcript assembly receives detached chunk copies, so reconciling later lifecycle
parts cannot rewrite earlier replay payloads or sequence numbers.
A cancellation accepted before completion remains cancelled even when the provider
ignores abort; a slow final save cannot turn it into a successful run.

Native command and language-service isolation explicitly require a user namespace
before disabling nested user namespaces. This preserves the existing filesystem,
environment and network restrictions on privileged bubblewrap launches. Native
apply/rollback fixtures now encode exact CRLF and end-of-file semantics; the
production patcher continues to preserve the bytes expressed by the approved diff.

Release preflight requires the selected clean, VERSION-matching tag to resolve to
the workflow's event commit before reusable CI runs. Packaging and clean-install
jobs check out that immutable commit. A manual dispatch against another revision
fails with instructions to select the release tag, so performance, policy, schema,
native isolation and other CI gates cannot qualify unrelated source.

The gateway README records Python's compatibility and workspace-service ownership
and its intentional unauthenticated loopback constraint. These source repairs do
not establish installed desktop, imported-model, hardware or upgrade qualification.
Their final source-validation receipts and bounded logs are retained separately
under `dist/ci-evidence/20261130-workbench/integration-repair/`; each receipt records
the actual command outcome and whether its source remained unchanged. Loopback
transport and the native namespace checks run outside the restricted sandbox;
their results are not installed-app or real-model performance evidence.

Pydantic under `packages/shared-types/python/shared_schema/` remains the schema
source. Generated TypeScript includes runtime admission/transport, persistence,
knowledge and task contracts. Schema drift tests deliberately reject hand edits
to every generated contract, including bounded legacy migration request/report
envelopes. Compatibility changes preserve original records.

The 30 November source validation receipts are in
`dist/ci-evidence/20261130-workbench/`. They cover the frontend unit and render
checks, runtime units and build, selected native tests, the schema and policy
checks, and the Python contracts and gateway regressions. The lane commands and
scope are retained alongside their outcomes. Real sockets, namespaces, installed
packages and model inference need the corresponding Linux workflows.

The anonymous-staging source receipt records 85 hotpath tests, including 15
transaction tests repeated on Btrfs, plus 55 selected desktop tests.
On 1 December the production transcript store hit kernel `ENOSPC` on the private
tmpfs. The probe preserved every primary, session and backup file, committed the
retry once under the original operation ID, and reopened the new draft with the
earlier receipts. The original fixture outside the mount was byte-identical.
The source receipts and bounded logs for this probe and the v12 qualification
contracts are in `dist/ci-evidence/20261130-workbench/transcript-storage/`.
The qualification selection passed 1,088 Python tests with one skip. Five
threaded TestClient transcript cases stalled in the broader selection and were
excluded from the passing receipt.

The desktop build manifest and main-window capability now both register the
workspace-scoped document read/save commands and the isolation and updater status
commands. Without both registrations, the packaged app cannot reach those
handlers. The existing Rust allowlist test checks registration and grants in both
directions and continues to verify that the renderer cannot call key readers or
the unguarded updater plugin.
A direct offline Rust workspace run passed 650 tests with six ignored. The
sandboxed receipt rerun failed 22 loopback socket tests with permission errors.
Two direct Linux integration tests passed on bubblewrap 0.13.1, including the
pinned read-only language-service mount. The sandboxed receipt rerun could not
resolve a trusted system bubblewrap binary. The task resource test
requires delegated cgroup v2 controllers, which the read-only local cgroup mount
cannot provide. The installed and delegated-runner gates remain open.

The 26 November workbench validation is retained in
`dist/ci-evidence/20261126-task-continuation/`. The socket-free checks covered
3,148 frontend unit tests, two mounted render tests, 902 runtime unit tests,
85 selected native tests, 148 gateway tests, 696 Python tooling and policy
tests, and 131 shared-contract tests with generated-schema drift verification.
The frontend entry was 619,215 bytes against the 620,000-byte budget. The runtime
bundled 235 inputs into 2,567 kB. Lint, type checks and strict offline Clippy passed.
This run used locally installed dependencies, Node 25.2.1 and pnpm 11.4.0.
The backend qualification follow-up has a separate source receipt. Installed Linux
workflows remain separate.

Source validation for durable schedules, workspace rebinding, diagnostics, PDF
citations and the paired installed gate is recorded under
`dist/ci-evidence/20261126-schedules-and-citations/`.

Source validation for native inference readiness, local reranking, language
service recovery and clean Linux package smoke contracts is recorded under
`dist/ci-evidence/20261126-readiness-and-release/`. The frontend and runtime
commands there exited zero. The evidence recorder rejected both runs because
source changed during validation.

Historical completed-command recovery validation (24 November):

- Frontend: 3,131 unit tests across 239 files, full ESLint/TypeScript, two render
  performance tests and a fresh build passed. Entry: 618,883/620,000 bytes with
  16 required lazy chunks and 91 JavaScript chunks.
- Runtime: 878 unit tests across 62 files; 71 focused permission/checkpoint tests;
  ESLint, TypeScript and fresh bundle passed (approximately 2,541 kB, 232 inputs,
  no dynamic require). The focused and full selections overlap.
- Recorded socket-free fault/performance/CI contracts: 437 tests passed. Shared
  contracts passed 131 tests; policy guards passed 63. Generated-schema, dependency,
  traceability, suppression, full Python Ruff/Mypy (113 files), and scoped
  qualification Mypy (five files) passed. Recorded commands exited zero with
  `sourceChanged=false` and `establishesInstalledQualification=false`.
- Durable command receipts/logs are in
  `dist/ci-evidence/20261124-runtime-effect/`; the evidence recorder's focused
  results are in `dist/ci-evidence/20261124-gateway-retention/`. Ten sanitized logs
  from completed frontend/runtime checks are retained separately under
  `dist/ci-evidence/20261124-retained-source-logs/`. That copy preserves diagnostics
  and does not reconstruct their original execution/source identity. Earlier
  `/tmp` logs may be absent after an environment restart.
- The installed suite at that point was `installed-linux-desktop-v5`. Its
  reports do not qualify the current continuation scenario.

Retained provider/model/knowledge follow-up validation:

- Frontend: 3,129 unit tests across 239 files; full ESLint, TypeScript and two
  mounted render-performance checks passed. Focused mounted tests cover blocked
  retries, native crash reasons, command/status ordering, failed preflight retries
  and saved task model readiness. These are jsdom source tests.
  The fresh production build passed: entry 618,766/620,000 bytes, 16 required lazy
  chunks and 91 JavaScript chunks. The unchanged limit has 1,234 bytes of headroom.
- Runtime: 875 unit tests across 62 files, ESLint, TypeScript and a fresh build
  passed after completion, callback and direct-child cancellation fixes. The fresh
  bundle is approximately 2,541 kB with 232 inputs and no dynamic require.
- Knowledge and installed-fault/performance contracts: 407 socket-free tests
  passed; three existing Poppler/async route cases were excluded. Knowledge's
  focused selection passed 43 tests. These overlapping selections are not a
  complete Python workspace count or installed qualification.
- Full Python Ruff and Mypy passed (113 project files); four qualification source
  files passed scoped Mypy. The model-crash suite is `installed-linux-desktop-v4`;
  report guards reject earlier suite identities and missing failure recovery.
- Shared contracts passed 131 tests and the generated-schema check after all
  TypeScript/build activity. Dependency, traceability and suppression gates passed;
  their 63 policy tests passed. Independent runtime, UI and fault-contract review
  found no remaining blocker in these repaired paths.

Latest logs: `/tmp/zoc-runtime-state-final-*.log`,
`/tmp/zoc-direct-subagent-*-20261123.log`, `/tmp/zoc-model-knowledge-final-tests.log`,
`/tmp/zoc-model-fault-final-mypy.log` and `/tmp/gateway-knowledge-*.log`.

Retained conversation recovery validation:

- Frontend: 3,109 tests across 238 files; full ESLint and TypeScript checks passed.
  Mounted tests cover failed reads, retained inputs, backup notices, explicit retry,
  late runtime discovery and draft-write/selection races. A final 13-test mounted
  recovery rerun passed against the saved source. Two deterministic mounted
  performance checks passed; these are not browser frame-rate
  or inference measurements.
- Canonical runtime unit suite: 851 tests across 62 files; full ESLint and TypeScript
  checks passed. A focused 102-test selection covers sticky checkpoint failures,
  cancellation during saves, effect/hook boundaries, same-run admission identity,
  per-step child receipts and later-provider failure. These selections overlap.
- Shared Python contracts: 131 tests, including 14 schema drift guards. Native
  receipt guards reject mismatched identity/counts and durations outside the
  observed request. The generated-schema check and all schema drift tests passed
  after TypeScript/build activity.
- Combined persistence/performance/desktop/fault contracts: 343 tests, including
  94 performance collector tests against synthetic proc/sysfs data and bounded
  corruption, backup, retry and full-disk regressions. Another 18 socket-free legacy
  transcript checks passed; five threaded TestClient cases were excluded. Scoped
  script Mypy and Ruff passed. Policy guards passed 63 tests. These counts describe separate selections
  and should not be summed as a full-workspace total.
- Full Python Ruff and Mypy passed; Mypy checked 113 project files. The four
  affected qualification/fault source files also passed scoped Mypy. Dependency,
  traceability and lint-suppression policies passed. Retained verification on the
  unchanged native source includes nine model-alias/argument checks, Rust formatting
  and strict offline locked all-target workspace Clippy.
- Fresh runtime bundle: approximately 2,537 kB, 232 source inputs, no dynamic
  require. Fresh frontend build: HTML-selected entry 618,059 bytes against the
  unchanged 620,000-byte limit; 16 required lazy chunks and 91 JavaScript chunks.
  The new inference inspector remains outside the entry bundle. Large lazy Monaco
  chunks remain subject to installed startup/performance qualification.

The preceding native command-scope selection passed four tests. Earlier archive, native review,
checkpoint and six compiler-fixture results remain retained source evidence; they
do not qualify the newly authored collectors or installed application workflows.

Current lane logs are under `/tmp/zoc-final-recovery-frontend-*.log`,
`/tmp/zoc-final-recovery-mounted-after-types.log`, `/tmp/zoc-recovery-*-20261123.log`,
`/tmp/zoc-durable-*.log` and `/tmp/gateway-durable-*.log`. Previous inference/native
lane logs remain retained evidence for those changes. No installer
was rebuilt or installed, desktop/server/browser/model launched, or real hardware
benchmark run. A previous broad native selection failed 18 socket-binding cases
in this sandbox. Earlier full Python and broader selections stalled in threaded
client/ASGI wakeup paths and were stopped. These are **not green full-suite results**.
Full threaded/socket-dependent Python and runtime suites, native namespace
enforcement, browser performance and installed workflows must run on unrestricted
Linux CI. The AST project graph is refreshed after final code changes; unsupported
grammars or partial extraction do not replace language compiler checks.

## Remaining release acceptance

The release gate is install → imported-model offline response → edit/diagnose a
repository → cited local/web answer → bounded task → verified selective application
→ restart recovery. It must exercise real TypeScript, Python and Rust repositories,
malformed tools, corrupt/full storage, stale edits, model crash/memory pressure,
missing sandbox support and denied network.

Publish measured first-token latency, generation speed, task success, cancellation
time, RAM and VRAM with model/quantization, engine and hardware versions. The
two-second cancellation target is retained as a test target; it is not a hardware
measurement from this session. Installation/upgrade must preserve models, settings,
secrets, knowledge and conversations before release readiness can be asserted.

Run the tagged Linux release workflow first and retain the two backend manifests
and six clean-install reports. Provision the CPU and AMD Vulkan runners with the
matching installed packages, pinned GGUF and fixture tools, then run the paired
desktop qualification workflow with the successful build's run ID and attempt.
Run the upgrade preservation checks from a
previous tagged install. Qualify OS secret recovery, signed installation, both
interruption points, signature rejection, denied authorization and rollback before
enabling updates. See [installed desktop qualification](../scripts/fixtures/DESKTOP_QUALIFICATION.md)
and [upgrade qualification](../scripts/fixtures/UPGRADE_QUALIFICATION.md).
