# Linux upgrade qualification

`scripts/upgrade_qualification.py` collects package and file-preservation evidence
while the prior and candidate applications are stopped. The release runner
supplies the seeded state. The interruption and mounted reopen checks below
bind their evidence to the same package transition. Signed updates require
separate acceptance evidence.

Copy `upgrade-qualification.example.json` into a private runner directory and replace
all placeholders. Pin the exact SHA256 of both prior and candidate `PROVENANCE.json`
files and of the completed contract. Both manifests must identify clean tagged Linux
x86_64 source, all five installed executables, and disabled updates. The candidate
must have a newer semantic version and different desktop executable bytes. Verify
the packages and provenance with `scripts/verify_linux_packages.py` in each
release's trusted build. Use the resulting archive filenames and manifests in the
upgrade contract.

The example uses the version 2 contract. Set `packageFormat` to `deb`, `rpm` or
`portable` and give each release its exact archive path. On Debian and RPM runners,
use the same installed executable directory in both phases. The verifier checks
the archive hash and size, reads its native package name, version and architecture,
and compares the system package database for every required executable. Debian
also requires the fully installed state. Verification requires a version change
within the same native package name.

For portable releases, point `installedBinDirs` at the two sibling
`zoc-studio-<version>/bin` directories. Capture the prior version before the
candidate directory exists. The verifier checks the selected archive's packaged
executables and the corresponding extracted binaries. The prior directory can
remain available during the candidate capture. Version 1 contracts and reports
remain readable using their shared `installedBinDir` and file-preservation checks.
Retain both archives at the paths in the contract through comparison. Version 2
verification rereads the archives. DEB verification uses `dpkg-deb`, DEB capture
also uses `dpkg-query`, and the RPM phases use `rpm`.

Provision a disposable application home, workspace and authorized model directory
separately. Seed settings, model weights, knowledge, sessions, a nonempty saved
draft, task records, recovery checkpoints and encrypted vault state through the
prior installed application. Review those seeds before pinning the contract. A
category name is a declaration about seeded files; hashes do not prove that their
contents contain a usable draft, task or model. Include all model shards and any
additional settings/knowledge/legacy sidecar paths as extra entries. Entries may
share a file when the actual store shares sessions, drafts and run checkpoints.
Each declared seed must contain at least one nonempty regular file before transition.

The example names current Desktop/Workspace Services storage locations. Replace
its session identity and model path with actual seeded values. Secret-service
backends may have no encrypted vault file: file evidence cannot cover external OS
keychain entries. Supply encrypted private vault state for this lane and retain a
separate actual secret-service reopen gate; never copy plaintext provider keys into
a report or claim keychain continuity from file hashes. Reports contain hashes,
sizes, relative paths, permissions and owners, with no file contents. Keep contracts
and reports private; hashes of low-entropy secrets can still reveal information.

Stop the application and its owned children before each capture. The runner owns
that phase ordering; the verifier does not inspect or terminate running processes.
It refuses detected changes while scanning. State paths and every ancestor are
opened without following symbolic links. Only bounded regular files are hashed;
model files stream in 1 MiB chunks rather than loading weights into memory. The
limits are 256 seed entries, 20,000 scanned nodes, depth 32, 64 GiB per file,
256 GiB aggregate state and 16 MiB per metadata/report file. File bytes, Unix
permissions and owner/group must remain unchanged. Missing files or whole seeds
are reported; additional files are recorded separately. Schema migrations that
modify a seeded original fail this strict preservation lane and need separately
reviewed compatibility/backup evidence, rather than an automatic exception.

Prepare an evidence directory outside the observed state roots and installations. Record the
contract digest through your trusted runner, then capture the prior phase:

```sh
python3 scripts/upgrade_qualification.py capture-before \
  --contract /private/runner/upgrade-contract.json \
  --contract-sha256 EXACT_CONTRACT_SHA256 \
  --output /private/evidence/BEFORE.json
```

The capture verifies all five currently installed executable hashes against the
prior manifest and checks the package identity before it records state. Retain the printed `reportSha256`
through the trusted runner. Perform the separately authorized package transition
using the dedicated runner's installation procedure. With the candidate installed
and application still stopped, capture the same private state:

```sh
python3 scripts/upgrade_qualification.py capture-after \
  --contract /private/runner/upgrade-contract.json \
  --contract-sha256 EXACT_CONTRACT_SHA256 \
  --output /private/evidence/AFTER.json
```

This capture requires the candidate package and executable bytes. Pin its printed
hash independently and compare both captures:

```sh
python3 scripts/upgrade_qualification.py verify \
  --contract /private/runner/upgrade-contract.json \
  --contract-sha256 EXACT_CONTRACT_SHA256 \
  --before /private/evidence/BEFORE.json --before-sha256 EXACT_BEFORE_SHA256 \
  --after /private/evidence/AFTER.json --after-sha256 EXACT_AFTER_SHA256 \
  --output /private/evidence/PRESERVATION.json
```

Exit 0 means the declared original files were preserved, 1 reports changed/missing
originals, and 2 refuses unsafe, changed, incomplete or inconsistent evidence.
Published evidence uses exclusive staging, file/directory synchronization and
create-only publication. Repeating identical publication verifies existing bytes
and refuses existing write permissions without changing the original. Differing
or corrupt evidence is preserved and refused. Read-only mode is an
application convention, not protection from another process owned by the same
user. Independently retained hashes detect edits to contracts/manifests/captures.

## Recover an interrupted upgrade

Use version 2 of the preservation contract. If you are collecting mounted
evidence, finish `observe-before` and close the prior application before
interrupting the upgrade. Run the native Debian or RPM transition in a disposable
container with loopback-only networking, the prior release and dependencies
installed, and both archives mounted read-only. Portable recovery uses the
private sibling version directories in the contract.

```sh
python3 scripts/upgrade_interrupted_recovery.py --execute \
  --contract /private/runner/upgrade-contract.json EXACT_CONTRACT_SHA256 \
  --before /private/evidence/BEFORE.json EXACT_BEFORE_SHA256 \
  --after-output /private/evidence/AFTER.json \
  --output /private/evidence/INTERRUPTION.json
```

The runner rechecks the stopped prior installation and seeded files before
starting the candidate. It interrupts the selected package during staging,
checks the staged desktop hash, and retries the same archive. Debian must
retain the prior version in a half-installed state. RPM must retain the prior
installed package in its database. Portable must leave the candidate unpublished
and preserve the prior executables. The runner verifies the recovered package
and compares seeded files with the original capture. Keep the printed
`afterSha256` and `reportSha256` for mounted verification.

## Mounted state after the package transition

Use `upgrade-mounted-reopen.example.json` with the version 2 preservation
contract. The mounted example is version 2 and includes the credential gate.
Seed a saved session with an identifiable completed local reply, tool
and inference receipts, and a nonempty draft. In the same workspace, seed an
indexed document and a task with a saved continuation checkpoint. Choose an
explicit theme and register the fixture model in the prior application. Pin the
fixture from these observations before the transition. Record SHA256 values of
the exact UTF-8 draft and reviewed document text. Keep the fixture private.

### Prepare synthetic credentials

On a Linux host with D-Bus and GNOME Keyring, run the native fixture exporter
from the trusted source checkout.

```sh
cargo test -p zoc-studio-desktop --lib --locked \
  export_installed_upgrade_credential_fixture -- --ignored --nocapture
```

The exporter prints an owner-only temporary directory containing
`data/keyrings/`, `.zoc-studio/secrets.vault`, and `keyring-value.sha256`.
It generates random synthetic values and writes the vault in the production
format. Copy the keyring directory and vault file once into the same relative
locations under the disposable application home before `capture-before`.
Keep their ownership and permissions. The application home and keyring
directory must be owned by the runner and accessible only to that account.
Use the digest file to set `keyringValueSha256`. Pin the executable paths and
hashes of `dbus-daemon`, `gnome-keyring-daemon`, `gdbus`, and `secret-tool` as
well as the desktop tools. Include the exact vault file in the preservation
contract's `secrets` category. The app's startup probe can rewrite the keyring's
encrypted store, so omit the keyring directory from the byte-for-byte
inventory. Use the same home throughout the upgrade and keep the seed in place.
Remove the exported temporary directory when the runner no longer needs it.

### Observe both installations

Run each observation in an unprivileged, isolated Linux environment with only
an up loopback interface. Use the same application home and workspace paths as
the preservation contract. The harness compares live stopped state with its
capture, starts the identified desktop through the pinned WebKitWebDriver and
Xvfb, and verifies the native workspace. It reopens the saved session, draft and
inference receipt, reads the document through its review surface, and inspects
the theme, model registration and task checkpoint. For version 2 it starts a
fresh owned Secret Service for each phase and checks the persistent keyring
credential against its pinned digest before and after the app runs. The app
confirms both credential entries through native IPC and verifies that an
unseeded control is absent. The service must have no keychain entry for the
encrypted canary, and the vault ciphertext must match the stopped-state
capture. Reports retain hashes and identities. Use disposable fixture state
because normal application startup can write settings and runtime metadata.

After `capture-before`, observe the prior release before installing the candidate:

```sh
python3 scripts/upgrade_mounted_reopen.py observe-before \
  --contract /private/runner/upgrade-contract.json EXACT_CONTRACT_SHA256 \
  --fixture /private/runner/mounted-fixture.json EXACT_FIXTURE_SHA256 \
  --before /private/evidence/BEFORE.json EXACT_BEFORE_SHA256 \
  --output /private/evidence/BEFORE-UI.json
```

After installation and `capture-after`, repeat with `observe-after`, `--after`
and `AFTER-UI.json`. Retain the printed hashes of both observations. Verify the
package transition, state preservation and mounted observations together. If
you ran the interruption harness, use the `AFTER.json` it created and include
its interruption receipt:

```sh
python3 scripts/upgrade_mounted_reopen.py verify \
  --contract /private/runner/upgrade-contract.json EXACT_CONTRACT_SHA256 \
  --fixture /private/runner/mounted-fixture.json EXACT_FIXTURE_SHA256 \
  --before /private/evidence/BEFORE.json EXACT_BEFORE_SHA256 \
  --after /private/evidence/AFTER.json EXACT_AFTER_SHA256 \
  --before-ui /private/evidence/BEFORE-UI.json EXACT_BEFORE_UI_SHA256 \
  --after-ui /private/evidence/AFTER-UI.json EXACT_AFTER_UI_SHA256 \
  --interruption /private/evidence/INTERRUPTION.json EXACT_INTERRUPTION_SHA256 \
  --output /private/evidence/MOUNTED-REOPEN.json
```

A passing mounted report records `mountedStateReopen: true`. Version 2 also
requires distinct private D-Bus identities and records
`installedSecretServiceReopen: true`. Version 1 fixtures and reports remain
verifiable with the credential gate pending. Omit `--interruption` for a standard
upgrade. The mounted report records `installedUpgradeQualified: true` only when
both credential and interruption evidence match the selected package format
and captures. Signed-update acceptance remains a separate release gate.

## Signed update feed

The updater accepts signed dynamic metadata for the installed Debian or RPM
bundle, with a separate CPU and Vulkan feed. Serve
`/updates/{os}/{arch}/{bundle}/{backend}/{currentVersion}`, using the backend
from the verified tagged `PROVENANCE.json` (`off` for CPU or `vulkan`).

Build the prior and candidate from separate clean version-tagged checkouts with
the same backend, disposable Tauri signing key and HTTPS origin. Use a trusted
TLS certificate for the qualification host and serve the artifacts on that
same origin.

```sh
ZOC_UPDATE_QUALIFICATION_FEED=https://packages.example.test/updates/ \
ZOC_UPDATE_QUALIFICATION_PUBLIC_KEY=/private/signing/qualification.key.pub \
  bash scripts/release.sh --update-qualification
```

The command writes to `dist/update-qualification/` and checks the embedded
profile against the staging inputs. Install the Debian or RPM artifacts in
disposable machines with private homes. Settings identifies the qualification
build. Both packages use the regular native package name and replace the
installed package in their fixture machine. For state preservation, add
`"updateQualification": true` to the packaged upgrade contract. Its verifier
requires both manifests to use the same origin, signing key and backend.

Obtain the pinned manifest SHA256 and matching native archive from the trusted
build. Use the pinned Tauri signer from the source checkout with the same
disposable key. Supply the final HTTPS artifact URL.

```sh
TAURI_SIGNING_PRIVATE_KEY_PATH=/private/signing/qualification.key \
  python3 scripts/build_update_feed.py \
  --manifest /private/candidate/PROVENANCE.json \
  --manifest-sha256 TRUSTED_CANDIDATE_MANIFEST_SHA256 \
  --package /private/candidate/zoc-ai-release.deb \
  --update-qualification \
  --from-version 1.2.3 \
  --artifact-url https://packages.example.test/zoc-ai-release.deb \
  --output /private/feed-staging/1.2.3.json
```

The offline builder checks the package hash, native identity and executable
bytes, then signs a private copy of the package and the metadata. It writes the
response to the specified local path using create-only publication. Generate one
response for each served installed version. Set `--from-version` to the exact
candidate version to serve the current response for that version.

The metadata contains the normal Tauri `version`, `url` and package
`signature` fields. Optional `notes` and `pub_date` are signed too. The
`zocRelease` object contains `schemaVersion` (2), `target` (linux), `arch`,
`bundle` (deb or rpm), `backend`, `fromVersion`, `artifactBytes`, `artifactSha256`, and
`provenanceSha256`. Use the final HTTPS artifact URL because update requests
refuse redirects.

Encode that metadata as a UTF-8 JSON document. Call its exact text the
payload. Sign a second file containing the bytes `ZOC-AI-UPDATE-FEED-V2`
followed by a newline and the exact payload bytes. Publish a response with
the metadata fields and an extra `zocSignedFeed` object containing `payload`
as a string and the second Tauri `.sig` contents as `signature`. The client
requires the other fields in the response to match the parsed signed
payload. Return signed metadata for installed versions that are current as
well. A response with no signed metadata cannot establish that status.

The release workflow uses disposable Tauri keys and native package fixtures
for both formats and backends. The desktop verifier checks the generated feed
and package signatures. Native unit tests also cover changed metadata, replay
across targets, invalid package signatures and changed package bytes.
The updater hands the verified package to `/usr/bin/pkexec` and the installed
system's `/usr/bin/dpkg` or `/usr/bin/rpm` once. The qualification desktop
session needs a running PolicyKit authentication agent.

For the uninterrupted trial, start with a fresh updater journal and run
`observe-before` with the signed update contract. Authorize the selected
candidate in **Settings → General** on the fixture desktop. Stop the app
after it opens the candidate, use `capture-after`, and run `observe-after`
on the offline fixture. This observation requires the native success journal
to identify the pinned candidate package and provenance hashes.

After rolling back to the pinned prior package in the same fixture, stop the
app and use `capture-before` to write a new `ROLLBACK.json` inventory. It
checks the reinstalled prior binary and package database while recording the
post-rollback state. Open it with the mounted observer:

```sh
python3 scripts/upgrade_mounted_reopen.py observe-rollback \
  --contract /private/runner/upgrade-contract.json EXACT_CONTRACT_SHA256 \
  --fixture /private/runner/mounted-fixture.json EXACT_FIXTURE_SHA256 \
  --rollback /private/evidence/ROLLBACK.json EXACT_ROLLBACK_SHA256 \
  --output /private/evidence/ROLLBACK-UI.json
```

Add both `--rollback PATH SHA256` and `--rollback-ui PATH SHA256` to the
paired `verify` command. Leave the update recovery notice visible through
the rollback observation, so the verifier can match the same completed
attempt and check that state created during the candidate run survives.

### Observe failed and interrupted updates

For each format, repeat the following trials from separate copies of the
stopped prior installation, using the same pinned fixture and absolute state
paths. Launch the qualification build with the fixture's home, workspace and
XDG paths. Set `XDG_DATA_HOME` to `<home>/data`. The app writes the journal at
`<home>/data/ai.zoc.studio.update-qualification/update-installation.json`.
Keep the original seeded files and leave the journal as written by the app.
Start each trial with a fresh journal and keep the signed feed reachable only
from the disposable qualification environment. Turn off **Settings → Privacy →
Offline mode** for this fixture before pinning the seed. The loopback-only
observations enforce offline mode through the environment and keep the saved
setting intact.

- **`before-handoff`**. Launch the prior qualification build with
  `ZOC_UPDATE_TRIAL_PAUSE=before-handoff`. Use **Settings → General** to check
  and select **Install and relaunch**. Terminate the identified desktop
  process while the journal reads `verifiedDownload`, within the 30-second
  checkpoint and before any installer invocation. The prior package must
  still be installed. The reopened app should show the verified-download
  notice and allow a fresh check.
- **`after-handoff`**. Launch without the checkpoint. Select **Install and
  relaunch** in a fresh PolicyKit session with no cached authorization. Wait
  for the real authorization prompt and `installerDispatched` journal, then
  terminate the identified desktop process while authorization is pending.
  Dismiss the remaining prompt and wait for the worker to exit. Check that
  the prior package is still fully installed. The reopened app should
  require package-manager review before allowing a new check.
- **`denied-elevation`**. With the valid feed and desktop still running,
  dismiss the real PolicyKit authentication dialog and wait for
  `authorizationCancelled`. Stop the app and confirm the prior package is
  still fully installed. The reopened app should require package-manager
  review. This trial requires the cancellation phase from a running agent.
- **`rejected-signature`**. On the disposable feed, replace only the
  `zocSignedFeed.signature` with a well-formed signature for a different
  payload. Keep the package URL and package signature as issued. With the
  prior app stopped and the journal absent, capture the original state. Run
  the observer with access to the fixture HTTPS feed. It checks for updates
  in Settings, requires the specific feed signature error, checks that no
  install action is displayed, and rechecks the package and seeded state after
  closing the app.

Use `capture-before` to record a separate prior inventory for each trial.
For the two interruptions and the elevation trial, capture after the
installer process has settled and before acknowledging recovery. Reopen
those three snapshots in a loopback-only network namespace. For example:

```sh
python3 scripts/upgrade_mounted_reopen.py observe-after-handoff \
  --contract /private/runner/upgrade-contract.json EXACT_CONTRACT_SHA256 \
  --fixture /private/runner/mounted-fixture.json EXACT_FIXTURE_SHA256 \
  --trial /private/evidence/AFTER-HANDOFF.json EXACT_AFTER_HANDOFF_SHA256 \
  --output /private/evidence/AFTER-HANDOFF-UI.json
```

Use `observe-before-handoff`, `observe-denied-elevation` and
`observe-rejected-signature` for the other cases with their own inventory and
output. Restore the valid feed after the rejected-signature observation.
Keep the supervisor and package-manager logs for the forced interruptions.
The mounted evidence records the durable phase and visible recovery, while
the trial logs record when the process was terminated.

Add a `--fault CASE INVENTORY INVENTORY_SHA256 OBSERVATION OBSERVATION_SHA256`
argument to the paired `verify` command for each trial. The verifier binds each
observation to the pinned prior package, corresponding inventory and trial
phase. For attempts that reached the journal, it also requires the pinned
candidate's archive and provenance hashes and a distinct attempt identity.
Both interruption receipts are required to clear the signed-update interruption
gate. Signature rejection and denied elevation clear their own gates.

The release acceptance still needs the hosted feed and real installed Debian
and RPM trials. Keep production update activation disabled until the
executable and user-state checks pass on the installed builds.

## Native Secret Service regression

The Linux CI gate runs the production credential store against disposable D-Bus
and GNOME Keyring processes. It saves a synthetic key and creates an encrypted
vault whose master is held by the private keyring. Fresh native test processes
reopen both values after the service restarts, check the encrypted bytes, and
verify that removal survives a second restart. The fixture uses its own home,
service sockets, and keyring files. Run it on a Linux CI host with `dbus-daemon`,
`gnome-keyring-daemon`, `gdbus`, and working Unix sockets.

```sh
cargo test -p zoc-studio-desktop --lib --locked \
  integration_linux_secret_service_reopens_credentials -- --ignored --nocapture
```

Execute the paired mounted observations above to qualify credential reopening
through both tagged packages.

Source tests create small portable archives and substitute native package
database responses:

```sh
.venv/bin/pytest scripts/tests/test_upgrade_qualification.py scripts/tests/test_upgrade_mounted_reopen.py
```
