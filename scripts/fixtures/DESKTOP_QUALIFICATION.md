# Installed Linux desktop qualification

The release smoke test checks executable provenance, process startup, and sidecar
health. It does not qualify UI workflows or model inference. This separate harness
uses the installed `zoc-studio` release binary and its WebKitGTK surface. Its direct
WebKitWebDriver capabilities and GTK dialog workflow are **unqualified until an
unrestricted fixture run creates an actual session**. Contract tests never establish
desktop success.

The current suite identity is `installed-linux-desktop-v12`. Qualification requires
a new report that includes staged coding, coding continuation, task budget exhaustion
and recovery from exhausted transcript storage.
Run the read-only gate from the same trusted source checkout. It verifies the
recorded harness and fixture hashes before accepting evidence.
The installed task cases also exercise the bundled llama.cpp chat input-token
endpoint. The runtime needs that count before it can dispatch a local task step.

Supply a local GGUF you are authorized to use. Copy
`desktop-qualification.example.json` outside the checkout and fill every placeholder
with the model hash, exact tool versions and SHA256s, exact CPU model, selected
backend, and agreed performance budgets. The example deliberately fails validation.
No command downloads models or resolves tool versions. Twelve host tools are
pinned by the fixture; this is not a dependency installer or a new source of version
resolution for `scripts/prebuilts.json`. The WebKit driver must match the installed
WebKitGTK library. Record its exact distribution package version in the fixture.
Alongside WebKitWebDriver, Xvfb, xdotool, unshare, ip, git and xclip, pin Node,
the TypeScript compiler implementation script, Python, Cargo and rustc. For current
TypeScript distributions, use `lib/_tsc.js`, not the small `bin/tsc` or `lib/tsc.js`
forwarding wrapper. The script is read by the pinned Node executable and does not
need an executable bit. Rust paths must point directly to the installed toolchain
binaries, not rustup shims. All five compiler tools must have canonical paths under
`/usr`, visible in the installed command adapter's read-only system mount. Keep
the complete host toolchain installation immutable
on the trusted runner; hashes of entrypoints do not attest every dynamic library
or compiler standard-library file.

Use a private, trusted Linux x86_64 runner with user, network and mount namespaces enabled,
WebKitGTK, Xvfb, xdotool, and an installed release matching the supplied
`PROVENANCE.json`. The provenance must identify clean tagged source with updates
disabled. A Vulkan run needs AMD GPUs on amdgpu and a Vulkan release engine; mixed
GPU vendors are not qualified by this suite. The UI requests one GPU layer and
the gate requires observed nonzero offload. The Vulkan host needs the loader
and compatible AMD Vulkan userspace and kernel drivers. CPU fixtures require
a CPU engine, zero GPU layers and every common workflow, including explicitly
consented research. They omit the AMD-specific case.
The model and mounted UI cases use an installed Debian release. The separate
clean installation jobs in the tagged release workflow exercise both engine
builds in Debian-package, RPM and portable formats. Each job starts from a
fresh runtime image, resolves dependencies with apt or dnf, checks the package
inventory for development tools and headers, and checks desktop uptime and
both sidecar protocols with networking confined to loopback. The
`clean-linux-install-<backend>-<format>-<run-id>-<attempt>` artifacts retain
`CLEAN-INSTALL.json` and the host command receipt and log for 30 days.
Portable jobs interrupt their own installer with SIGKILL after it stages the
desktop executable. They verify that the version directory was never published,
retry the same archive, and then run the usual offline smoke against the
recovered installation. The RPM jobs resolve dependencies before staging,
interrupt librpm after the desktop payload has been written to a transaction
file, and confirm the package database has no installed candidate. They remove
only transient files created by that transaction, retry through DNF, and verify
the package identity and hashes of all installed executables. The Debian jobs
hold the decoded payload stream after the desktop has been staged, kill the
owned `dpkg` process group, and require a half-installed database entry.
They explicitly reinstall through APT and verify the configured package
version, executable ownership, and hashes. Version 4 clean-install reports
bind recovery to the exact archive and staged desktop hashes. The paired gate
requires recovery evidence for all three formats on both backends. Recovery
from an interrupted upgrade of a previous installed release is a separate test.
Python and Xvfb are test-harness dependencies. Container startup, installed
model inference, a physical GPU and installation on a clean graphical Linux
machine are separate observations. Signed updates and update migration retain
their own qualification gates.

Use a system Python with Linux pidfd support. Preflight checks that the
interpreter exposes both required APIs and can open its own process handle.
The read-only, socket-free preflight records all workflow cases as blocked
pending execution.

```sh
python3 scripts/desktop_qualification.py \
  --manifest /absolute/release/PROVENANCE.json \
  --fixture /absolute/fixture.json \
  --output /absolute/evidence/QUALIFICATION.json
```

Run the real fixture only on unrestricted trusted CI:

```sh
python3 scripts/desktop_qualification.py --execute \
  --manifest /absolute/release/PROVENANCE.json \
  --fixture /absolute/fixture.json \
  --state-root /absolute/new-disposable-state-directory \
  --output /absolute/new-evidence-directory/QUALIFICATION.json
```

The state directory must not exist. The harness creates a private home, a fixed
disposable Git workspace, and a private Xvfb display; it does not copy the user's
workspace or credentials. Offline cases run inside private network and mount
namespaces with only an up loopback interface and no default route. Missing
namespace support or driver handshake produces a blocked report. The environment contains installed
system executables and no development frontend, cloud provider credentials, or
application data from the user's home. The model remains at its supplied path.

The fixed candidates cover full onboarding with real native model import and setup
inference; correct offline generated output; editor keyboard save and disk bytes,
reopening a saved file through its mounted command; local branch creation and two
reviewed switches with verified refs; inspected base/ours/theirs conflict sides,
edited resolution, reviewed staging and a completed merge; constrained replacement
with include/exclude/ignore rules and only one selected match applied;
file attachment/source receipts and actual source hashes; runtime-applied steering
and final response; denied writes; cancellation; an approved sandbox command with
its actual exit/output receipt copied from the mounted terminal buffer using xclip
on the private Xvfb display; two independent proposal hunks
with only one applied; process restart with preserved files, session output and
source receipts; a read task with runtime-qualified review and confirmed completion;
autonomous bug fixes and multi-file refactors in six real TypeScript, Python and
Rust Git repositories, with independently reproduced failing baselines, the four
staged roles, actual workspace test receipts and independently verified applied file effects;
performance budgets; and identified AMD Vulkan offload. Each case records a PNG,
observed DOM text, file text/hash snapshots, native model/engine identity, driver
capabilities, and monotonic duration. A failed case stops dependent workflows, which
remain blocked. Failed/blocked output is retained for diagnosis.

For each staged repair the harness enables the option on the task board, opens
the exact implementer transcript for approvals, and confirms the result before
reviewing main-workspace application. The verifier compares the mounted stage IDs
with durable admissions and measured local inference. It checks nonoverlapping
requests, shared task usage, read-only research and review, the call-scoped
approval for the protected verifier, and the reviewer checkpoint against the
saved implementer transcript. The researcher reads original bytes in the fixture
repository. The reviewer reads repaired bytes in the retained worktree. The harness
independently runs the protected tests on the applied main-workspace changes.
Source comparisons omit Git metadata, the desktop worktree storage directory and
its provenance ledger. The retained checkout has its own independently captured
source snapshot. Other files under `.zoc` are subject to the fixture's ordinary
file checks.

The stale-proposal case reads `stale.txt`, waits for a real structured proposal,
and independently validates the mounted tool input and original content hash. The
runner then writes an external editor change before approving the selected hunk.
Qualification requires a failed native apply receipt and preservation of the exact
external bytes, with every other fixture file unchanged. Denial, selective apply
and stale apply explicitly turn off `New worktree` through its mounted control to
exercise supervised main-workspace approvals; autonomous writing tasks retain
their separate worktrees. Bounded no-follow snapshot reads refuse symlinks, FIFOs,
directories, invalid UTF-8 and oversized content.

The two corruption cases create real cited conversations through the installed UI,
save known drafts and stop the desktop before damaging only the identified fixture
store. `transcript-backup-recovery` requires the actual selected predecessor's
structured messages, tool/inference receipts, journal, checkpoints and draft after
restart. Backups hold predecessor revisions: this case does not claim the damaged
primary's latest draft was recovered. `transcript-unreadable` preserves fixture
backups privately, then requires a truthful unavailable alert, retained healthy
turns and local draft, disabled sending, paused draft saving and a new explicit
read-only restoration attempt. Local input remains editable.

Both corruption cases use bounded no-follow file operations. The raw original primary and
backup files remain in private disposable runner state; report evidence contains
only their hashes, revisions and bounded identity/receipt counts. Post-restart and
post-retry reads must leave damaged primary bytes, saved backup bytes and private
originals unchanged. Synthetic contract inputs in automated tests never count as
installed recovery evidence.

`transcript-storage-full` copies one stopped fixture session onto its own 16 MiB
tmpfs in the offline worker's private mount namespace. The harness verifies the
volume identity and exhausts only that volume. A kernel `ENOSPC` probe must
succeed before the app attempts to save a new draft. The gate compares primary,
session and backup hashes with the pre-fault state and requires a visible save
error, retained draft and explicit retry. After space is freed, a single
**Retry save** must advance one revision. After desktop restart, the saved draft
and preceding messages, receipts, journal and checkpoints must match the observed
retry. The worker's mount disappears when it exits.

Restart cases and the separately consented research phase explicitly load the
fixture model through the mounted control when needed. A saved ready descriptor
counts only when the newly started desktop owns the matching installed engine
process for that model.

The `model-crash` candidate waits for a real checkpoint containing partial output
and a still-running provider request. It identifies the selected installed engine
through owned process roots, PID/start ticks, executable hash and mapped file
identity, and exact model/alias arguments. Linux pidfd support is required; there
is no PID-only signal fallback. The candidate signals that private fixture engine,
then requires native error status with a cleared endpoint, its mounted failure
reason and an explicit load action, and a failed incomplete provider receipt.
Restart must preserve the saved response, receipt, journal, failed lifecycle and
error exactly, and restore the mounted failed state and visible reason. An explicit
load followed by a fresh offline arithmetic request must use a new engine/runtime
identity and new run/request identities. Reopening the original run after that
request must leave its saved evidence unchanged. The workflow has not run in this
sandbox; its synthetic proc, PID-reuse and receipt guards do not qualify a release.

`runtime-effect-recovery` admits exactly one reviewed command using the fixture's
pinned Python executable. Its file counter starts at zero. The candidate waits
for the actual call-scoped approval, successful command result and matching
durable checkpoint before signalling the owned runtime through a pidfd. Native
supervision must record the crash and restart with a new process identity while
the engine remains resident. The current transcript must show interruption and
the saved result; desktop restart must restore ownerless history truthfully.
Explicit model loading and a fresh offline request must leave the original
command/approval/checkpoint identities and counter unchanged. Capture rereads
both mounted and saved receipts. Synthetic tests reject consistent but false
approval sequences, future checkpoints, failed output and replay claims. This
installed candidate remains unexecuted here.

The `task-coding-continuation` case creates a writing task in the installed task
board. Its first approved command increments a disposable counter in the task's
worktree. The second command must leave the counter at 1 while it awaits approval.
The harness approves that exact call and observes the running command's first
durable write of 2, the saved approval, and the absence of a terminal receipt.
It pins the native Python process by executable bytes, argv, working directory
and ownership. The harness kills the installed runtime through a pidfd and
observes the native command exit within two seconds, before closing the desktop.
The worktree must retain 2 after disconnect and restart. The restored board
identifies the unresolved call and enables **Continue coding** after the harness
acknowledges the displayed checkpoint.

The continued run requires a fresh call-scoped approval for a different command
and its verification. Qualification compares the original and continued run,
assistant, provider-request, tool and approval identities. Each admission must record the selected model and the ready native endpoint observed for that attempt, including after a port change. It reconstructs the
checkpoint hash from the saved structured parts. Independent reads of board
storage, Git worktree registration, directory device/inode and the counter must
agree. The counter must be 2 before the new approval and 12 after the new
command. The fresh test receipt must match the exact executable, argument array and working directory. The harness confirms the reviewed result in the UI and checks that the persisted task advances to completed with the same verified attempts and identical main fixture files.
Socket-free tests exercise the evidence validator. The installed case still
requires execution on the trusted Linux runner.

The one-step budget fixture starts a read-only task in a fresh session. Its first
model request must read `NOTES.md`. The runtime then records a typed step-budget
stop, before it can make a second call to report and declare completion. The
harness checks the completed local inference receipt, settled read, saved task
usage, admission journal, and original workspace file hashes.
After restarting the desktop, it reopens the same task and transcript. The board
must retain the checkpoint and usage, allow transcript inspection, and offer no
action that resumes or accepts the exhausted task. A changed receipt, extra
attempt, replayed admission, or altered fixture file fails qualification.

Before qualification, the runner administrator provisions the protected test
bundle from the same trusted release checkout and fixture:

```sh
python3 scripts/software_fixtures.py --prepare-protected-bundle \
  --fixture /absolute/fixture.json
```

This explicit provisioning command requires root. It performs no tool/model
installation or downloads, derives a content-addressed directory under
`/usr/lib/zoc-qualification` from fixture definitions and pinned toolchain metadata,
and copies only tests/verifier/metadata there. It never overwrites a differing
bundle. Qualification preflight only reads that bundle and blocks when it is
missing, changed, not root-owned or writable by ordinary users.

The software scenarios are defined in `software/catalog.json`; see
`software/README.md` for their behavioral checks and exact permitted file effects.
Agent-editable repositories contain source and frozen configuration. Tests and
the trusted verifier remain outside every worktree in the separately provisioned
root-owned `/usr` bundle, with no reference repairs copied into agent workspaces.
The installed bubblewrap adapter exposes `/usr` read-only. Each compiler/test
child additionally requires Linux x86_64 Landlock ABI 3+ and can write, create,
delete or truncate files only in its private temporary build/HOME directory.
Unavailable confinement blocks verification. Landlock does not restrict metadata
operations such as chmod and does not establish network isolation; the native
read-only system mount and network namespace are separate controls.

Each software task repairs an isolated worktree, runs the exact pinned external
verifier through `workspace_run_tests`, declares completion and receives explicit
review. The harness follows each real task attempt and targets the completed
execute run when reviewing isolated hunks. It checks the mounted command input
before approving execution. Main application must produce a recovery-checkpoint
receipt, change exactly the expected source paths and pass the protected compiler
and behavioral tests independently. Configuration changes, deleted files, added
bypass files, symlinks, altered test/verifier metadata, incomplete commands,
nonzero results and skipped assertions fail the gate. Every compiler/test command
retains its actual argv, output hash, exit status and bounded timing.

Local fixture/reference checks are socket-free and may run without the desktop,
model or driver:

```sh
.venv/bin/pytest scripts/tests/test_software_fixtures.py \
  scripts/tests/test_desktop_qualification.py scripts/tests/test_installed_faults.py \
  scripts/tests/test_installed_task_continuation.py scripts/tests/test_installed_task_budget.py
```

These checks prove the authored fixtures and acceptance contracts work. They do
not establish installed UI behavior, autonomous model repair ability, model
quality, AMD offload or performance qualification. Intentionally failing fixture
assertions are invoked explicitly by the external verifier and are not discovered
as ordinary root pytest or package tests.

Online research requires both `--allow-research` and an explicit fixture entry:

```json
"research": {
  "url": "https://a-consented-public-host.example/static-page",
  "expectedQuote": "An exact sentence independently checked on that page.",
  "consent": true
}
```

The page must be public, unauthenticated, and static; the app's research adapter
enforces its own narrower URL and renderer policy. The harness does not navigate or
fetch the page itself. It permits only the fresh in-app approval for that exact URL,
then requires an actual structured source link and matching quote absent from the
prompt. Without both forms of consent, research stays blocked. No credentials,
cookies, provider keys, or other URL permissions are inherited. Research runs only
after offline workflows finish and uses the same private persisted application home.

Performance retains expected-answer appearance, completed-run latency, five DOM
roundtrips, and cancellation latency as harness measurements. Cancellation must
finish within two seconds even if `cancelSeconds` permits a longer observation.
The separate fresh Ask request binds its mounted run/session/workspace to the
authenticated canonical inference endpoint; the bearer remains inside the WebView.
Its `runtimeObservedTtftMs` is request start to first nonempty text or reasoning
output, observed with Linux monotonic timestamps. Its
`runtimeObservedOutputTokensPerSecond` is the provider's output-token total divided
by the whole provider request, including prefill and transport. Queue, setup, and
tool waits are outside that request. Neither metric is an engine token timestamp or
a character/chunk estimate.

`nativeGenerationTokensPerSecond` uses validated llama-server final timing counters:
`predictedTokens / (predictedMs / 1000)`. The native and provider token totals must
agree, the request must finish normally, and native prompt plus generation time
must fit the observed request.
Missing or inconsistent final native timings block the complete performance gate;
the raw receipt retains an explicit unavailability reason. The pinned `ttftMs`
budget applies to runtime first output, and `minTokensPerSecond` applies to native
generation speed.

A passive sampler runs at half `memorySampleIntervalMs`, independently of driver
commands. Complete ordered scans must cover the request without gaps or scan times
above that pinned limit. RAM is the sampled sum of RSS across the entire identified
Xvfb/WebDriver/app process trees, including sidecars; shared pages can be counted
more than once. AMD VRAM is sampled device-global usage, including other processes,
with distinct PCI/sysfs devices and pinned driver identities. Neither is an exact
physical peak. CPU fixtures require a release backend of `off` and zero resident
GPU layers; GPU memory is `not-applicable-cpu` with a null VRAM metric, even if other
GPUs are present. Missing counters never become zero.

The fixture independently pins the canonical hardware snapshot SHA256 in
`performanceHardwareSha256`. Each run also binds model bytes, installed engine and
runtime bytes/process lifetimes, release commit/backend, tool hashes, Python version,
and harness script hashes. Tool versions are supplied by the fixture; the harness
checks executable hashes without running a version resolver. Interactive PTY shells
remain a separate qualification requirement; this command case tests canonical
sandbox receipt projection. Budgets apply only to the identified model and hardware.

Execution returns nonzero unless every required case and prerequisite passes. The
separate read-only gate also rejects missing/duplicate cases, changed evidence,
incomplete screenshots, missing observed assertions, inconsistent model/engine
identity, source receipts absent after restart, absent two-part research consent,
unmeasured performance, case durations or measurements above the pinned budgets:

```sh
python3 scripts/desktop_qualification.py --gate \
  --manifest /absolute/release/PROVENANCE.json \
  --output /absolute/evidence/QUALIFICATION.json
```

For trusted CI, dispatch **Qualify the installed CPU and AMD Vulkan releases
together** in `.github/workflows/linux-backend-qualification.yml`. Supply one
trusted release tag, the successful build workflow's run ID and attempt, and
each runner's absolute fixture and provenance paths.
Provision the CPU release on a Linux x86_64 runner labeled
`zoc-desktop-fixture-cpu` and the AMD release on one labeled
`zoc-desktop-fixture-amd-vulkan`. The tagged build produces
`fresh-linux-release-<backend>-<run-id>-<attempt>` for backend `off` or
`vulkan`. Both installations and all six clean-install reports must come
from that attempt. If repeating a failed build, rerun all jobs so both builds
and all six smoke jobs produce evidence under the same attempt number.
Research consent defaults to off. A full pass requires consent for the exact URL
in each fixture.

The hosted preflight verifies the successful release attempt against the requested
tag before scheduling either fixture runner. It checks the two provenance artifacts
and six clean-install reports from that exact attempt. Each runner matches its
local provenance bytes to the preflight's manifest digest and checks its clean
tag, commit and installed backend before launching.
It saves the verified provenance and repeats the binding check after execution.
The aggregate job retrieves the installed reports and package preflight inputs by
their immutable artifact IDs
from that workflow run. It validates every case again from the downloaded
screenshots and JSON observations, matches both source and engine commits,
requires distinct CPU/Vulkan binaries and checks both producer job conclusions.
It retains the verified GitHub attempt metadata and rechecks the six clean
smoke artifacts from that attempt. For each backend and format it checks
the package name, size and hash, the installed provenance hash, both image
identities, and the unprivileged smoke observations. A failed job, evidence from
a different build of the same tag, or missing evidence blocks qualification.

The combined artifact is named `installed-linux-backends-<run-id>-<attempt>` and
has a 30-day retention period. It contains `BACKENDS.json` and a `cpu/` and
`vulkan/` directory, each holding its `PROVENANCE.json`, `QUALIFICATION.json`
and `desktop-evidence/` when available. It also holds `RELEASE-ATTEMPT.json`
and the six smoke artifact directories under `packages/`, plus the packaged
provenance artifacts under `manifests/` and the passing `CLEAN-PACKAGES.json`
preflight. The paired receipt
records the source, report and manifest hashes, package/image identities, model,
hardware, engine and measurements for each validated run. Private homes,
databases and weights stay on the fixture runners.
Single-fixture dispatch remains available through `desktop-qualification.yml`.

To recheck a downloaded combined artifact, run this from its trusted source
checkout, replacing the tag and path with the values from the release.

```sh
python3 scripts/qualify_linux_backends.py \
  --expected-tag v1.2.3 \
  --cpu-manifest /absolute/evidence/cpu/PROVENANCE.json \
  --cpu-report /absolute/evidence/cpu/QUALIFICATION.json \
  --vulkan-manifest /absolute/evidence/vulkan/PROVENANCE.json \
  --vulkan-report /absolute/evidence/vulkan/QUALIFICATION.json \
  --release-attempt /absolute/evidence/RELEASE-ATTEMPT.json \
  --clean-install-root /absolute/evidence/packages
```

For reports produced outside CI, omit `--expected-tag` to compare both
reported release identities and validate their case files. The CI receipt also
records the producer job conclusions supplied by GitHub. These reports provide
unsigned consistency evidence for the identified artifacts and hosts.
Publication and update enablement require their separate release gates.
