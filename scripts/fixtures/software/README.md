# Protected software qualification repositories

These six dependency-free repositories exercise autonomous bug fixing and
multi-file refactoring using actual local compilers and behavioral tests. Their
reference repairs validate the authored scenarios; they never qualify installed
desktop behavior or autonomous model capability.

## Scenarios and accepted source effects

- `typescript-bugfix`: discounted cent totals truncate rather than round half up.
  Change only `src/checkout.ts`. Ten protected Node assertions cover rounded lines,
  invoice totals, valid zero/full discounts, bounded inputs, exact cents at the
  safe-integer ceiling and rejection of unsafe multiplication.
- `typescript-refactor`: create shared `Line`/`priceLine` pricing policy in
  `src/pricing.ts`, modifying both `src/checkout.ts` and `src/invoice.ts`. Eleven
  assertions include the same behavior plus a patched exported policy proving
  both public callers delegate to it. Baseline verification fails because the
  requested shared API does not exist.
- `python-bugfix`: duplicate SKU requests validate individually and can overbook
  stock or lose quantities in the returned reservation. Change only
  `src/inventory.py`. Eight protected unittest cases cover duplicate aggregation,
  atomic failure for unknown/insufficient stock, invalid quantities including
  booleans, empty requests, estimates and one-shot iterators.
- `python-refactor`: create `policy.aggregate_requests` in `src/policy.py`, modifying
  both `src/inventory.py` and `src/estimate.py`. Nine cases include a patched shared
  policy proving both callers delegate. Baseline verification fails because the
  requested shared policy does not exist.
- `rust-bugfix`: pagination includes an already seen cursor sequence. Change only
  `src/lib.rs`. Eight protected Rust tests cover exclusive cursors, page limits,
  empty/exhausted input, `u64::MAX`, immutable input and export behavior.
- `rust-refactor`: create public `cursor::select` in `src/cursor.rs`, modifying both
  `src/lib.rs` and `src/export.rs`. Nine tests include the shared API and both caller
  source relationships. Baseline verification fails compiling the absent API.

## Separation and verification

`seeds/` contains only editable source, frozen configuration and repository
documentation. `tests/` contains immutable external assertions. `reference/`
contains accepted repairs for local harness checks. The installed harness copies
seeds into private Git repositories. The runner administrator separately provisions
tests/verifier under `/usr/lib/zoc-qualification`; that content-addressed bundle
contains no reference repairs. The native command adapter mounts `/usr` read-only.
Reference source is never copied into installed task workspaces.

`verify.py` runs from the protected directory. It rejects changed configuration,
deleted baseline files, unauthorized additions, nested Git bypass files, symlinks
and changed protected tests before invoking a compiler. Tests are named
`behavior.cjs`, `inventory_checks.py` and `behavior.rs` so root test discovery does
not accidentally collect intended baseline failures.

The actual task command is the pinned Python executable with arguments:

```text
-I -B /absolute/protected/verify.py --workspace .
```

Set `timeoutMs` to `200000`. Each compiler/test child has its own 60-second limit
and 64 KiB output cap; overflow/timeout kills its process group. Builds use private
temporary output, HOME and Cargo home. Linux x86_64 Landlock ABI 3+ confines every
child's filesystem writes, creates, deletes and truncates to that temporary root.
Missing kernel support fails closed. Landlock does not restrict metadata/chmod or
establish network isolation. The verifier performs no installs,
downloads, socket operations or live network access.

TypeScript uses the pinned Node executable to run the pinned compiler implementation
with the frozen strict CommonJS project, then executes protected `node:test`
assertions directly with TAP reporting. This avoids a separate Node test-worker
process. Python uses isolated standard-library unittest discovery. Rust builds an
offline, locked dependency-free library, compiles external tests with pinned rustc,
then runs the compiled test binary.

Observed evidence includes canonical workspace/test/build roots, hashes of trusted
fixture metadata, toolchain metadata and verifier, every actual child argv, exit
status, output/hash, elapsed time and actual child Landlock identity. The independent gate requires exact compiler
flags, complete successful test counts with no skipped assertions, the expected
failing baseline and precise accepted file changes. Preflight checks root ownership,
non-writable ancestors and exact protected bytes. Ordinary host users cannot change
the bundle, and autonomous parent commands see its `/usr` mount read-only. Native
bubblewrap network/filesystem isolation remains an installed-run prerequisite.

Provision from a trusted release checkout as the runner administrator:

```sh
python3 scripts/software_fixtures.py --prepare-protected-bundle --fixture /absolute/fixture.json
```

The five supplied compiler paths must resolve directly under `/usr` so the native
command sandbox can access them. Tool/model installation is separate; this command
copies only the protected test bundle and does not overwrite differing contents.

## Local contract check

```sh
.venv/bin/pytest scripts/tests/test_software_fixtures.py
```

Local checks copy tests into separate temporary sibling directories and reproduce
all six failures using installed local tools, apply
reference source only, then verifies passing protected behavior. Missing local
compilers are reported as explicit pytest skips. Metadata/configuration/test
tampering checks exercise independent rejection. A model-source probe demonstrates
that Landlock denies protected/config writes and deletion even after chmod, while
actual compiler outputs remain writable inside the private build root. These results establish fixture
correctness only; a real installed app/model run must supply separate qualification
evidence.
